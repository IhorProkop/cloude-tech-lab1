# Обробка вимірювань

Повідомлення з черги `cloude-tech-lab3-measurements` обробляє одна Lambda-функція `cloude-tech-lab3-processor`.
Її запускає event source mapping SQS, пачками до 10 повідомлень. Функція перевіряє кожне повідомлення,
передає його модулю свого типу датчика і записує всі валідні вимірювання пачки в Aurora одним
`BatchExecuteStatement` через RDS Data API.

## Потік даних

```mermaid
flowchart LR
    E[Емулятор<br/>3 датчики, 20-100 мс] -->|POST /measurements<br/>x-api-key| G[API Gateway REST<br/>ключ, usage plan,<br/>JSON-схема]
    G -->|SendMessage<br/>202 messageId| Q[(SQS<br/>measurements)]
    Q -->|event source mapping<br/>пачка до 10, до 1 с,<br/>до 5 одночасно| P[Lambda processor<br/>диспетчер]
    P --> T[temperature.mjs<br/>C/F/K -> C]
    P --> H[humidity.mjs<br/>%]
    P --> I[illuminance.mjs<br/>lx/fc -> lx]
    T & H & I -->|BatchExecuteStatement<br/>INSERT ... ON CONFLICT DO NOTHING| D[(Aurora Serverless v2<br/>PostgreSQL, measurements)]
    P -->|PutItem<br/>attribute_not_exists| N[(DynamoDB<br/>raw-measurements)]
    P -.->|batchItemFailures| Q
    Q -.->|3 невдалі отримання| DLQ[(SQS<br/>measurements-dlq)]
    C[Клієнт] -->|GET /sensors/id/history| G
    G -->|AWS_PROXY| HI[Lambda history] -->|ExecuteStatement| D
```

## Чому одна функція-диспетчер

`processor/index.mjs` розбирає тіло, бере модуль за `sensor_type` з таблиці
`HANDLERS_BY_SENSOR_TYPE` і отримує від нього нормалізоване значення, одиницю, причину аномалії за діапазоном і
поріг стрибка. Сам запис у базу спільний для всіх типів.

Чому так:

- **Обробка однакова за формою.** Усі три типи проходять ті самі кроки (розбір, перевірка, нормалізація,
  запис в одну таблицю), відрізняються лише одиниці й пороги. Це ~20 рядків на тип, а не окремі сервіси.
- **Одна черга, одне event source mapping, один набір прав.** Менше ресурсів у Terraform і менше точок
  налаштування `batch_size`, visibility timeout і DLQ.
- **Ліміт одночасних виконань акаунта - 10.** Три функції з власними mapping мали б поділити його між собою
  (мінімум `maximum_concurrency` для SQS - 2 на кожну), а одна функція отримує 5 і лишає 5 для `history`.
- **Пачки змішаних типів.** Один виклик записує 10 повідомлень будь-яких типів одним запитом у базу, а не три
  неповні пачки.
- **Новий тип датчика** - новий модуль і рядок у `HANDLERS_BY_SENSOR_TYPE`, плюс значення в enum схеми API і
  CHECK таблиці.

Альтернатива - окрема функція на тип із маршрутизацією на рівні черги чи теми:

```
API Gateway -> SNS-тема measurements -> підписка з filter policy {"sensor_type": ["temperature"]} -> SQS temperature -> Lambda temperature
                                     -> підписка {"sensor_type": ["humidity"]}                    -> SQS humidity    -> Lambda humidity
                                     -> підписка {"sensor_type": ["illuminance"]}                 -> SQS illuminance -> Lambda illuminance
```

SNS фільтрує за атрибутом повідомлення або (з `FilterPolicyScope = MessageBody`) за полем тіла. Переваги:
незалежне масштабування і розгортання кожного типу, окремі DLQ і alarm, помилка в коді одного типу не зачіпає
інші, можна додати іншого споживача (наприклад, архів у S3) новою підпискою без зміни приймача. Недоліки: утричі
більше черг, функцій, ролей і mapping; три функції змагаються за 10 одночасних виконань; додатковий
сервіс і вартість SNS. Ця схема виправдана, коли типи обробляються по-різному (різні бази, різні команди, різні
вимоги до затримки). Тут обробка однакова за формою, тож обрано диспетчер.

## Що робить кожен модуль

| Модуль | Приймає | Перерахунок | Норма | Стрибок-аномалія |
| --- | --- | --- | --- | --- |
| `temperature.mjs` | `C`, `°C`, `F`, `°F`, `K` | у C: `(F - 32) x 5/9`, `K - 273.15` | -40..60 C | `abs(delta) > 5 C` |
| `humidity.mjs` | лише `%` | без змін | 0..100 % | `abs(delta) > 10 %` |
| `illuminance.mjs` | `lx`, `fc` | у lx: `fc x 10.764` | 0..120 000 lx | `abs(delta) > 20 000 lx` |

Модуль повертає `normalized_value` (округлено до 3 знаків), `normalized_unit`, причину аномалії за діапазоном
(`temperature 75 C outside normal range -40..60 C`) і поріг стрибка. Одиниця, що не відповідає типу, - це
помилка `InvalidMeasurementError`, а не аномалія.

`delta` рахується в SQL у момент вставки (`processor/insert-measurements.sql.mjs`): `LEFT JOIN LATERAL` бере
останнє вже збережене вимірювання цього датчика з `measured_at` меншим за нове (зворотний прохід по
унікальному індексу `(sensor_id, measured_at)`, один рядок) і віднімає нормалізовані значення. Якщо
`abs(delta)` більше порогу, до причини додається `jump of 74.92 C exceeds 5 C`. Обидві причини
об'єднуються через `; `, а `is_anomaly = true`, якщо є хоча б одна.

Чому в SQL, а не в коді: попереднє значення лежить у базі, і окремий `SELECT` на кожне повідомлення означав би
ще 10 запитів на пачку. Усередині пачки повідомлення сортуються за `measured_at`, а `BatchExecuteStatement`
виконує набори параметрів послідовно в одній транзакції, тож друге вимірювання датчика в пачці бачить перше
(перевірено: 3.0 C, 3.5 C, 75 C в одній пачці дали `delta` null, 0.5 і 71.5 з причиною стрибка).

## Запис пачки

```
BeginTransaction
BatchExecuteStatement  INSERT ... ON CONFLICT (sensor_id, measured_at) DO NOTHING   x N наборів параметрів
ExecuteStatement       SELECT sensor_type, count(*), count(*) FILTER (WHERE is_anomaly)
                         FROM measurements
                        WHERE received_at = now() AND (sensor_id, measured_at) IN (<ключі пачки>)
                        GROUP BY sensor_type
CommitTransaction
```

Другий запит потрібен для журналу: скільки рядків справді вставлено (решта - дублікати) і скільки з них
аномалій (стрибок рахується в SQL, тож функція сама цього не знає). Чому не `RETURNING id, is_anomaly`:
`BatchExecuteStatement` для Aurora PostgreSQL не повертає результатів `RETURNING`, `updateResults[].generatedFields`
порожні (перевірено). Чому `received_at = now()`, а не `xmin = pg_current_xact_id()`: Data API виконує кожен
набір параметрів пачки в підтранзакції з власним xid (рядок отримав xmin 6667 при xid транзакції 6666), тож
фільтр за `xmin` не знаходив нічого. `now()` - час початку транзакції, однаковий для всіх її підтранзакцій, і
саме його отримує `received_at` за замовчуванням. Рядок, збережений раніше іншою транзакцією, має інший
`received_at`. Фільтр за ключами пачки йде по унікальному індексу, тож запит читає не більше 10 рядків.

Транзакція ще й робить запис пачки атомарним: якщо будь-який крок упав, `RollbackTransaction` скасовує все, і
повтор усієї пачки не залишить половини рядків.

Обмеження: standard queue не гарантує порядку, і 5 паралельних викликів пишуть одночасно. Якщо попереднє
вимірювання ще в іншій пачці, `delta` порахується від того, що вже збережене на момент вставки (або буде `null`,
якщо нічого немає). Для дрейфу на 20-мілісекундних вимірюваннях різниця мізерна, а точний ряд можна отримати
запитом з віконною функцією `lag()` під час читання.

## Аномалія проти помилки

| | Приклад | Що відбувається |
| --- | --- | --- |
| Аномалія | `temperature 75 C`, `humidity 120 %`, стрибок на 74 C | вимірювання валідне, зберігається з `is_anomaly = true` і `anomaly_reason` |
| Помилка | невідомий `sensor_type`, `temperature` в `lx`, невалідний JSON, `value: "80"`, немає `location` | повідомлення не можна обробити, воно йде в `batchItemFailures`, решта пачки зберігається |

API Gateway уже відкидає більшість помилок схемою, але функція перевіряє все сама: у чергу можна написати і в
обхід шлюзу (`aws sqs send-message`), а одиницю проти типу схема не перевіряє взагалі.

## Ідемпотентність

SQS гарантує доставку щонайменше один раз: повідомлення може прийти повторно, якщо виклик упав, перевищив
visibility timeout або SQS віддала копію. Емулятор теж може надіслати те саме вимірювання двічі, якщо повторить
запит після мережевої помилки, коли перший уже дійшов.

Захист - природний ключ вимірювання: `UNIQUE (sensor_id, measured_at)` і `INSERT ... ON CONFLICT (sensor_id,
measured_at) DO NOTHING`. Повторна вставка нічого не змінює, функція рахує її як `duplicates` і вважає
повідомлення успішно обробленим.

Чому не `messageId` SQS: він ідентифікує повідомлення в черзі, а не вимірювання. Два `POST` з тим самим тілом
(повтор емулятора після тайм-ауту) дають два різні `messageId` і пройшли б як два рядки. Природний ключ ловить
обидва випадки, не потребує окремої таблиці оброблених повідомлень з TTL і працює в тій самій інструкції, що й
вставка, без окремої транзакції. Він же - індекс для запиту історії.

## Partial batch response

Mapping має `function_response_types = ["ReportBatchItemFailures"]`. Функція повертає

```json
{"batchItemFailures": [{"itemIdentifier": "<messageId>"}]}
```

і SQS видаляє з черги всі повідомлення пачки, крім перелічених. Без цього одна помилка повертала б у чергу всю
пачку з 10 повідомлень, і 9 валідних оброблялися б повторно (без дублів завдяки `ON CONFLICT`, але зайвими
записами і викликами).

- Невалідне повідомлення - лише його `messageId` у `batchItemFailures`.
- Впав сам запис у базу (`BatchExecuteStatement` повернув помилку після повторів) - у `batchItemFailures`
  ідуть усі валідні повідомлення пачки, і SQS повторить їх. Повтор безпечний завдяки `ON CONFLICT`.
- Необроблений виняток у функції - SQS вважає невдалою всю пачку.

## Що відбувається з повідомленням, яке не вдалося обробити

1. Повідомлення лишається в черзі невидимим до кінця visibility timeout (180 с від отримання).
2. Потім воно знову видиме, і mapping віддає його в нову пачку. `ApproximateReceiveCount` зростає.
3. Після 3-го невдалого отримання (`maxReceiveCount = 3`) SQS переносить його в
   `cloude-tech-lab3-measurements-dlq`, де воно зберігається 14 діб.

Повторюються і тимчасові збої (база недоступна), і постійні (одиниця `lx` для температури). Постійна помилка
трьома спробами не виправиться, але функція не розрізняє їх надійно, тож рішення лишається за DLQ: туди
потрапляє лише те, що тричі не вдалося, а обробка решти не зупиняється. Кожна невдала спроба пише в журнал рядок
`message-failed` з причиною і `receiveCount`.

## Журнал

Функція пише в stdout чисті JSON-рядки (без префікса Lambda), log group `/aws/lambda/cloude-tech-lab3-processor`
створює Terraform з retention 7 днів до самої функції.

Один рядок на пачку:

```json
{"time":"...","event":"batch-processed","received":10,"valid":9,"failed":1,"aurora":{"stored":9,"duplicates":0,"anomalies":1,"failed":0},"dynamodb":{"stored":9,"duplicates":0,"failed":0},"byType":{"temperature":{"valid":3,"auroraStored":3,"anomalies":1,"dynamodbStored":3},...}}
```

Блоки `aurora` і `dynamodb` з'явилися разом із записом сирих вимірювань у DynamoDB ([NOSQL.md](NOSQL.md)); у
прикладах перевірок нижче, зроблених до цього, лічильники Aurora ще на верхньому рівні (`stored`,
`duplicates`, `anomalies`).

І окремий рядок на кожне невдале повідомлення:

```json
{"time":"...","event":"message-failed","messageId":"...","receiveCount":1,"reason":"unit \"lx\" is not valid for temperature, expected C, F or K","body":"{...}"}
```

Коли база прокидається після паузи, клієнт Data API пише `database-waking-up` на кожен повтор.

## Параметри

| Параметр | Значення | Чому |
| --- | --- | --- |
| `batch_size` | 10 | один `BatchExecuteStatement` на 10 рядків замість 10 запитів. Більша пачка - довший запис і більше повторної роботи, якщо впаде запис у базу; понад 10 AWS ще й вимагає `maximum_batching_window` від 1 с |
| `maximum_batching_window_in_seconds` | 1 | при 150 повідомленнях/с пачка набирається за ~70 мс, а при слабкому потоці виклик не чекає більше секунди |
| `scaling_config.maximum_concurrency` | 5 | ліміт акаунта - 10 одночасних виконань; 5 для обробника, решта для `history` і `migrate`. Крім того, це обмежує кількість одночасних запитів до Aurora з 2 ACU |
| timeout функції | 30 с | запис пачки - десятки мілісекунд, але клієнт Data API чекає до ~20 с, поки база прокинеться після паузи |
| visibility timeout черги | 180 с | 6 x timeout, рекомендація AWS: з урахуванням batching window і повторів при throttling повідомлення не стане видимим, поки його ще обробляють |
| `maxReceiveCount` | 3 | тимчасовий збій має 2 шанси на повтор (до ~6 хв), постійна помилка не крутиться в черзі 4 доби |
| пам'ять | 256 МБ, arm64 | функція чекає на мережу, а не рахує; arm64 на ~20% дешевший за x86 |

Функції працюють поза VPC: до бази вони звертаються через публічний HTTPS-endpoint Data API з IAM-авторизацією,
тож не потрібні ні NAT, ні VPC endpoints, ні ENI в підмережах, а холодний старт не залежить від мережі VPC.

## Права

| Роль | Дозволено | На що |
| --- | --- | --- |
| `cloude-tech-lab3-processor-function` | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes` | лише основна черга |
| | `rds-data:BeginTransaction`, `BatchExecuteStatement`, `ExecuteStatement`, `CommitTransaction`, `RollbackTransaction` | лише кластер `cloude-tech-lab3-db` |
| | `secretsmanager:GetSecretValue` | лише секрет головного користувача кластера |
| | `logs:CreateLogStream`, `logs:PutLogEvents` | лише `/aws/lambda/cloude-tech-lab3-processor` |
| `cloude-tech-lab3-migrate-function` | `rds-data:ExecuteStatement`, секрет, власна log group | |

`logs:CreateLogGroup` немає ні в кого: групи створює Terraform. Доступу до DLQ обробник не має.

## Перевірка

12.12.2026. Перший запуск обробника розібрав 9003 повідомлення, які лежали в черзі після перевірки
приймача ([INGEST.md](INGEST.md)): черга спорожніла за ~40 с, у `measurements` - 9003 рядки, усі ключі
унікальні.

Емулятор 60 с проти хмари (18:13:37-18:14:37 UTC, 3 датчики по 20 мс), обробник працює паралельно:

| Показник | Значення |
| --- | --- |
| Прийнято API (`202`) | 9 002 з 9 002 |
| Нових рядків у `measurements` | 9 002 |
| Журнал: сума `received` / `stored` / `duplicates` / `failed` | 9 002 / 9 002 / 0 / 0 |
| Аномалій (база і журнал) | 188 (~2%: 1% викидів і стрибок назад після кожного) |
| Пачок | 907, з них 899 по 10 повідомлень |
| Тривалість виклику | середня 121 мс, максимум 764 мс |
| Одночасних виконань | максимум 5, throttling 0, помилок 0 |
| Черга | до ~70 повідомлень у роботі, порожня через 25 с після кінця прогону |
| `received_at - measured_at` | медіана 5.7 с, максимум 25.9 с |

Пропускна здатність обробника ~5 x 10 / 0.121 ≈ 400 повідомлень/с, утричі більше за потік емулятора. Затримка в
кілька секунд - це розгін event source mapping: після простою SQS-поллери Lambda додаються поступово, а пачки
до 1 с чекають у batching window.

Дублікати: два однакові `POST` з `curl-dup-01` (два різні `messageId`) - один рядок, у журналі пачка
`"received":1,"stored":0,"duplicates":1`.

Перерахунок одиниць: `98.6 F` збережено як `37.0 C`, `100 fc` - як `1076.4 lx`.

Помилка в пачці: `temperature` з `unit: "lx"`, надіслане посеред 10-секундного прогону емулятора:

```
{"event":"message-failed","messageId":"ca25a630-...","receiveCount":1,"reason":"unit \"lx\" is not valid for temperature, expected C, F or K","body":"{\"sensor_id\":\"curl-bad-unit-02\",...}"}
{"event":"batch-processed","received":10,"stored":9,"duplicates":0,"anomalies":0,"failed":1,"byType":{"temperature":{"valid":4,"stored":4,"anomalies":0},"illuminance":{"valid":3,"stored":3,"anomalies":0},"humidity":{"valid":2,"stored":2,"anomalies":0}}}
```

9 сусідніх повідомлень збережено, повернулося в чергу лише одне.
