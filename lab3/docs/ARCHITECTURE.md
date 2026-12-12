# Архітектура

Конвеєр телеметрії без постійно запущених серверів: емулятор датчиків -> API Gateway -> SQS -> Lambda -> Aurora і
DynamoDB, кадри камери - напряму в S3, історія - через той самий API Gateway. Постійно працює лише емулятор
(локально або в Docker), усе інше запускається подіями і оплачується за використання. Уся інфраструктура -
`lab3/terraform`, регіон eu-central-1.

## Схема

```mermaid
flowchart LR
    subgraph local[Локально або Docker]
        E[Емулятор<br/>3 датчики 20-100 мс<br/>камера 10-30 с]
    end

    subgraph api[API Gateway REST, stage v1, x-api-key, usage plan]
        PM[POST /measurements<br/>JSON-схема]
        PU[POST /uploads]
        GH[GET /sensors/id/history]
    end

    E -->|вимірювання| PM
    E -->|запит upload URL| PU
    PU -->|AWS_PROXY| UL[Lambda upload-url]
    UL -.->|presigned PUT 5 хв| E
    E -->|PUT кадру| S3[(S3 camera<br/>SSE-S3, 7 днів)]

    PM -->|SendMessage, IAM-роль| Q[(SQS measurements<br/>visibility 180 с)]
    Q -->|event source mapping<br/>пачка 10, до 5 одночасно| P[Lambda processor<br/>диспетчер за sensor_type]
    Q -.->|3 невдалі отримання| DLQ[(SQS measurements-dlq<br/>14 діб)]
    DLQ -.-> AL[CloudWatch alarm<br/>DLQ > 0] -.-> SNS[SNS alerts<br/>email]

    P -->|HeadObject| S3
    P -->|BatchExecuteStatement<br/>Data API| A[(Aurora Serverless v2<br/>PostgreSQL 17, 0-2 ACU)]
    P -->|PutItem| D[(DynamoDB<br/>raw-measurements, TTL 30 днів)]

    C[Клієнт] --> GH
    GH -->|AWS_PROXY| H[Lambda history]
    H -->|ExecuteStatement| A
    H -->|Query| D
    H -.->|presigned GET 10 хв| C
    C -->|image_url| S3

    M[Lambda migrate<br/>aws_lambda_invocation] -->|schema.sql| A
```

## Компоненти

| Компонент | Що це | Призначення | Ключові параметри |
| --- | --- | --- | --- |
| Емулятор (`emulator/`) | Node.js 24 без залежностей, Dockerfile | 3 датчики і камера у Львові, статистика надсилання | інтервали 20-100 мс і 10-30 с, до 50 запитів одночасно, 2 повтори на 5xx і мережеві помилки |
| API Gateway `cloude-tech-lab3-api` | REST API, REGIONAL, stage `v1` | публічна точка входу, автентифікація ключем, ліміти, валідація | API key і usage plan 200 запитів/с, burst 400, 500 000 на добу; модель `Measurement` (draft-04) |
| `POST /measurements` | інтеграція типу AWS у SQS | покласти вимірювання в чергу без функції | роль лише з `sqs:SendMessage`; відповідь `202 {"messageId"}`, помилки схеми - `400` |
| `POST /uploads` -> Lambda `upload-url` | AWS_PROXY | видати підписаний URL для кадру | `image/png`/`image/jpeg`, до 1 048 576 байт; PUT на 5 хв з підписаними типом, розміром і `If-None-Match` |
| S3 `cloude-tech-lab3-camera-<account>` | бакет | кадри камери | block public access, BucketOwnerEnforced, SSE-S3, lifecycle 7 днів |
| SQS `cloude-tech-lab3-measurements` | standard queue | буфер між приймачем і обробкою | visibility 180 с, long polling 20 с, 4 доби, SSE-SQS, redrive після 3 отримань |
| SQS `...-measurements-dlq` | standard queue | повідомлення, які не вдалося обробити | 14 діб, `redrive_allow_policy` лише для основної черги |
| Lambda `processor` | nodejs24.x, arm64, 256 МБ, 30 с | перевірка, нормалізація, аномалії, запис у дві бази | event source mapping: пачка 10, вікно 1 с, `maximum_concurrency` 5, partial batch response |
| Aurora `cloude-tech-lab3-db` | Serverless v2 PostgreSQL 17.11, Data API | оброблені вимірювання, `delta`, аномалії, історія | 0-2 ACU, пауза через 3600 с, приватні підмережі без IGW і NAT, SG без вхідних правил |
| DynamoDB `...-raw-measurements` | on-demand | сирі повідомлення як прийшли, друге джерело історії | ключі `sensor_id` + `measured_at`, TTL `expires_at` 30 днів |
| Lambda `history` | nodejs24.x, arm64, 256 МБ, 30 с | `GET /sensors/{id}/history` з Aurora або DynamoDB | `from`, `to`, `limit` 1..1000, `source`; `image_url` для камери |
| Lambda `migrate` | nodejs24.x, arm64 | створити й оновити схему | викликається з Terraform при зміні SHA-256 `schema.sql` |
| CloudWatch alarm + SNS | `...-measurements-dlq-not-empty`, `...-alerts` | лист, коли щось потрапило в DLQ, і коли DLQ розібрано | `ApproximateNumberOfMessagesVisible > 0`, 60 с, дії на ALARM і OK |
| CloudWatch Logs | `/aws/lambda/cloude-tech-lab3-*` | JSON-журнали функцій | retention 7 днів, групи створює Terraform |
| IAM | роль на кожну функцію і на інтеграцію API Gateway | мінімальні права на конкретні ARN | `processor`: SQS, `BatchExecuteStatement`/`ExecuteStatement`, секрет, `PutItem`, `s3:GetObject camera/*` |

Документи за компонентами: [INGEST.md](INGEST.md), [PROCESSING.md](PROCESSING.md), [DATA.md](DATA.md),
[DLQ.md](DLQ.md), [NOSQL.md](NOSQL.md), [BLOB.md](BLOB.md).

## Три сценарії

### Вимірювання

1. Датчик `temp-lviv-01` кожні 20 мс створює вимірювання, емулятор шле `POST /v1/measurements` з `x-api-key`.
2. API Gateway перевіряє ключ і usage plan (`403`/`429`), тіло за JSON-схемою (`400`) і від імені ролі робить
   `SendMessage` у чергу. Клієнт отримує `202 {"messageId"}` за десятки мілісекунд.
3. Event source mapping забирає пачку до 10 повідомлень (чекає до 1 с) і викликає `processor`, не більше 5
   викликів одночасно.
4. Диспетчер розбирає кожне повідомлення, модуль типу переводить одиниці й перевіряє норму. Невалідні
   повідомлення - у `batchItemFailures`.
5. Валідні повідомлення паралельно пишуться в Aurora (`BatchExecuteStatement`, `ON CONFLICT DO NOTHING`, `delta`
   і стрибки рахуються в SQL) і в DynamoDB (`PutItem` з `attribute_not_exists`). Другий запит до Aurora рахує,
   скільки рядків вставлено.
6. SQS видаляє оброблені повідомлення. Невдале повертається через 180 с, після 3 спроб - у DLQ, alarm шле лист.

Затримка від вимірювання до запису - ~0.2 с у сталому режимі (p95 ~0.4 с), див.
[PROCESSING.md](PROCESSING.md#заміри).

### Кадр камери

1. Емулятор генерує PNG і просить `POST /v1/uploads` з типом і розміром.
2. `upload-url` формує унікальний ключ `camera/cam-lviv-01/<дата>/<час>-<uuid>.png` і повертає presigned PUT на
   5 хв.
3. Емулятор завантажує байти напряму в S3. Інший тип чи розмір - `403`, повторний PUT - `412`.
4. Лише після `200` від S3 емулятор надсилає звичайне вимірювання `camera` з `object_key` - далі як у першому
   сценарії, але модуль `camera.mjs` ще перевіряє об'єкт через `HeadObject` (існує, розмір збігається, тип
   `image/*`).

Через API Gateway, SQS, Lambda і бази проходить лише ключ об'єкта ([BLOB.md](BLOB.md)).

### Запит історії

1. Клієнт: `GET /v1/sensors/temp-lviv-01/history?from=...&to=...&limit=100&source=aurora` з `x-api-key`.
2. API Gateway перевіряє ключ і викликає `history` (AWS_PROXY).
3. `history` перевіряє параметри (`400` з описом), читає з Aurora (`ORDER BY measured_at DESC LIMIT`, індекс
   `(sensor_id, measured_at)`) або з DynamoDB (`Query` з `ScanIndexForward=false`).
4. Для рядків камери додає `image_url` - presigned GET на 10 хв.
5. Якщо база на паузі, клієнт Data API повторює запит до ~20 с (пробудження заміряно - ~17 с, [DATA.md](DATA.md)).

## Чому serverless і чим масштабування відрізняється від лаби 2

У лабораторній 2 той самий клас задачі (асинхронний запис через чергу) робили ECS-сервіси на Fargate:
застосунок за ALB і обробник, що постійно опитує SQS, з автомасштабуванням за метриками CloudWatch.

| | Лаба 2: ECS Fargate | Лаба 3: Lambda |
| --- | --- | --- |
| Одиниця масштабування | задача 0.25 vCPU / 512 МБ, 1-3 задачі | виклик функції на пачку з 10 повідомлень, до 5 одночасно |
| Хто вирішує масштабувати | Application Auto Scaling за alarm `ApproximateNumberOfMessagesVisible` (поріг 500, step scaling, cooldown) | event source mapping сам додає поллерів і викликів, коли в черзі є повідомлення |
| Швидкість реакції | ~2.5 хв від перетину порогу до нової задачі (метрика SQS із запізненням ~1.7 хв плюс старт задачі) | секунди: холодний старт ~0.2-1 с, черга розсмоктується за 20-40 с від початку потоку |
| Мінімум | 1 задача app і 1 обробник 24/7, $0.014195 за годину кожна (~$10.36 на місяць) | 0 викликів без повідомлень; платні лише Aurora (до паузи) і зберігання |
| Стан і з'єднання | пул з'єднань до RDS у кожній задачі | функції без стану, з'єднаннями керує Data API |
| Межа | кількість задач і їхній CPU | ліміт одночасних виконань акаунта (10) і `maximum_concurrency`, а далі - сама база |
| Що треба налаштовувати | пороги, cooldown, health checks, образ, ALB | `batch_size`, `maximum_concurrency`, visibility timeout, DLQ |

Головна відмінність: у лабі 2 масштабування - це реакція на метрику, яка з'являється із запізненням, тож черга
встигала вирости до 8 000 повідомлень, поки додалась друга задача. Тут масштабування закладене в сам тригер:
кожна пачка - окремий виклик, а обмеження задається явно (`maximum_concurrency = 5`), щоб не перевантажити базу.
Ціна - холодні старти на початку потоку і жорсткий ліміт паралельності акаунта, а вузьким місцем стає те, що
не масштабується так само: реляційна база (див. «Заміри»: 2 ACU при 150 вимірюваннях/с).

## Вартість мільйона повідомлень

Розрахунок для 1 000 000 вимірювань звичайних датчиків (без камери), eu-central-1, без безкоштовного рівня.
Фактичні величини - з прогонів 12.12.2026 (ітерація 4 у [PROCESSING.md](PROCESSING.md#заміри)): 18 016
повідомлень дали 1 803 виклики processor (9.99 на виклик), середня тривалість 104 мс, 2 виклики Data API на
пачку, 186 порожніх `ReceiveMessage` за прогін, Aurora 2 ACU при 150 вимірюваннях/с, 816 байт журналу на
виклик, 0.82 I/O Aurora на вимірювання (`VolumeWriteIOPs` + `VolumeReadIOPs` 36 508 за годину з 44 716
записаними рядками), 238 байт на рядок разом з індексами (`pg_total_relation_size`).

| Позиція | Формула | Вартість |
| --- | --- | --- |
| API Gateway REST | 1 000 000 запитів x $3.70 / млн | $3.700 |
| SQS | (1 000 000 `SendMessage` + ~110 000 `ReceiveMessage` (1 на пачку + порожні) + ~100 000 `DeleteMessageBatch`) = 1.21 млн x $0.40 / млн | $0.484 |
| Lambda, запити | 100 000 викликів x $0.20 / млн | $0.020 |
| Lambda, обчислення (arm64) | 100 000 x 0.104 с x 0.25 ГБ = 2 600 ГБ-с x $0.0000133334 | $0.035 |
| RDS Data API | 100 000 пачок x 2 запити = 200 000 x $0.42 / млн (тіло менше 32 КБ - 1 запит) | $0.084 |
| Aurora, ACU | 1 000 000 / 150 за с = 6 667 с = 1.85 год x 2 ACU = 3.70 ACU-год x $0.14 | $0.519 |
| Aurora, I/O | 820 000 I/O x $0.22 / млн | $0.180 |
| Aurora, зберігання | 1 000 000 x 238 байт = 0.22 ГБ x $0.119 за ГБ-місяць | $0.027 / місяць |
| DynamoDB, запис | 1 000 000 `PutItem` x 1 WRU (елемент < 1 КБ) x $0.7625 / млн | $0.763 |
| DynamoDB, зберігання | ~0.3 ГБ, у межах 25 безкоштовних ГБ-місяців | $0 |
| CloudWatch Logs | 100 000 x 816 байт = 0.076 ГБ x $0.63 за ГБ | $0.048 |
| **Разом** | | **≈ $5.86** |

Найбільша частина - API Gateway REST (63%): кожне вимірювання - окремий HTTP-запит. Далі DynamoDB (13%) і
Aurora (12%). Сама обробка (Lambda + Data API + SQS) - ~$0.62, бо пачки по 10 ділять кількість викликів на 10.
На 150 вимірюваннях/с мільйон набирається за 1.85 год, тобто година роботи емулятора на максимальній частоті
коштує ~$3.2, а 10-хвилинна демонстрація (90 000 вимірювань) - ~$0.53.

Що не входить у ціну мільйона, але є в рахунку:

- **Aurora до паузи.** Після потоку база ще годину тримає 0.5-2 ACU (`seconds_until_auto_pause = 3600`): до
  2 x $0.14 = $0.28 на сесію.
- **Фіксоване щомісяця.** Секрет Secrets Manager $0.40 (сторінка цін Aurora: «Customers will also incur charges for
  AWS Secrets Manager»), alarm $0.10, зберігання Aurora і бекап за 1 день.
- **Порожні опитування.** У простої event source mapping продовжує long polling черги; після прогону кількість
  порожніх `ReceiveMessage` спадала з 83 до 6 за хвилину, у межах безкоштовного мільйона SQS.
- **Камера.** На кадр - ще 2 запити API Gateway (`/uploads` і `/measurements`), виклик `upload-url`, `PUT` у S3
  ($0.0054 за 1 000) і `HeadObject` ($0.0043 за 10 000), зберігання $0.0245 за ГБ-місяць до 7 днів.
- **Безкоштовні рівні** (не враховані вище): SQS - 1 млн запитів на місяць для всіх; Lambda - 1 млн запитів і
  400 000 ГБ-с на місяць; Data API - 1 млн запитів на місяць у перший рік; API Gateway REST - 1 млн викликів на
  місяць 12 місяців лише для нових акаунтів.

Джерела цін (eu-central-1, станом на 12.12.2026):

| Ціна | Джерело |
| --- | --- |
| API Gateway REST $3.70 / млн (перші 333 млн) | AWS Price List API, `AmazonApiGateway`, `EUC1-ApiGatewayRequest` |
| SQS standard $0.40 / млн, 64 КБ = 1 запит, 1 млн безкоштовно | Price List `AWSQueueService`, `EUC1-Requests-Tier1`; [SQS pricing](https://aws.amazon.com/sqs/pricing/) |
| Lambda arm64 $0.0000133334 / ГБ-с, $0.20 / млн запитів | Price List `AWSLambda`, `EUC1-Lambda-GB-Second-ARM`, `EUC1-Request-ARM`; [Lambda pricing](https://aws.amazon.com/lambda/pricing/) |
| Data API $0.42 / млн (перший 1 млрд), 32 КБ = 1 запит | файл цін, з якого сторінка [Aurora pricing](https://aws.amazon.com/rds/aurora/pricing/) показує регіональну таблицю (`rds-aurora-storage.json`, «Aurora PostgreSQL Data API requests», EU (Frankfurt)); у Price List API Data API немає |
| Aurora Serverless v2 $0.14 / ACU-год, I/O $0.22 / млн, зберігання $0.119 / ГБ-місяць | Price List `AmazonRDS`, `EUC1-Aurora:ServerlessV2Usage`, `EUC1-Aurora:StorageIOUsage`, `EUC1-Aurora:StorageUsage` |
| DynamoDB on-demand $0.7625 / млн WRU, 1 WRU на 1 КБ, 25 ГБ безкоштовно | Price List `AmazonDynamoDB`, `EUC1-WriteRequestUnits`, `EUC1-TimedStorage-ByteHrs`; [DynamoDB on-demand pricing](https://aws.amazon.com/dynamodb/pricing/on-demand/) |
| CloudWatch Logs $0.63 / ГБ, alarm $0.10 / місяць | Price List `AmazonCloudWatch`, `EUC1-DataProcessing-Bytes`, `EUC1-CW:AlarmMonitorUsage` |
| S3 PUT $0.0054 / 1 000, GET $0.0043 / 10 000, $0.0245 / ГБ-місяць | Price List `AmazonS3`, `EUC1-Requests-Tier1`, `EUC1-Requests-Tier2`, `EUC1-TimedStorage-ByteHrs` |
| Secrets Manager $0.40 / секрет / місяць | Price List `AWSSecretsManager`, `EUC1-AWSSecretsManager-Secrets` |

Ціни з Price List API отримано командою
`aws pricing get-products --region us-east-1 --service-code <код> --filters Type=TERM_MATCH,Field=location,Value="EU (Frankfurt)"`.
