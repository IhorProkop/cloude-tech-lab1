# Lab 3: serverless pipeline for IoT sensors

A serverless pipeline that carries sensor readings from an emulator through API Gateway and SQS to a Lambda
function that writes them to a database.

Лабораторна робота 3: конвеєр обробки телеметрії на serverless-сервісах AWS (eu-central-1). Емулятор трьох
датчиків і камери надсилає вимірювання в REST API, API Gateway кладе їх у чергу SQS, функція Lambda обробляє
пачки і пише в Aurora Serverless v2 (через Data API) і в DynamoDB, кадри камери завантажуються напряму в S3, а
окремий запит повертає історію датчика з будь-якої з баз. Усе, крім емулятора, описано в Terraform.

## Схема

```mermaid
flowchart LR
    E[Емулятор<br/>temperature, humidity,<br/>illuminance, camera] -->|POST /measurements| G[API Gateway REST<br/>x-api-key, usage plan,<br/>JSON-схема]
    E -->|POST /uploads| G
    E -->|PUT кадру| S3[(S3)]
    G -->|SendMessage| Q[(SQS)]
    G -->|AWS_PROXY| U[Lambda upload-url]
    Q -->|пачки по 10| P[Lambda processor]
    Q -.->|3 невдачі| DLQ[(DLQ)] -.-> AL[Alarm -> SNS email]
    P --> A[(Aurora Serverless v2)]
    P --> D[(DynamoDB)]
    P -->|HeadObject| S3
    C[Клієнт] -->|GET /sensors/id/history| G -->|AWS_PROXY| H[Lambda history]
    H --> A
    H --> D
```

Детально - [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Публічна адреса приймача

```
https://b5wp2f8kje.execute-api.eu-central-1.amazonaws.com/v1/measurements
```

Усі маршрути вимагають заголовок `x-api-key`. Ключ не публікується: його видає `terraform output -raw api_key`.
Адреса діє, доки розгорнуто стенд; після `terraform destroy` і нового `apply` вона буде іншою
(`terraform output -raw ingest_url`).

| Маршрут | Що робить |
| --- | --- |
| `POST /v1/measurements` | вимірювання -> валідація -> SQS, відповідь `202 {"messageId"}` |
| `POST /v1/uploads` | підписаний URL для завантаження кадру камери в S3 |
| `GET /v1/sensors/{sensor_id}/history` | історія датчика, `from`, `to`, `limit`, `source=aurora\|dynamodb` |

## Структура

```
lab3/
├── README.md                          цей файл
├── docs/                              документація українською
│   ├── ARCHITECTURE.md                схема, компоненти, сценарії, вартість мільйона повідомлень
│   ├── INGEST.md                      приймання: схема повідомлення, API Gateway, пряма інтеграція в SQS
│   ├── PROCESSING.md                  обробка: диспетчер, ідемпотентність, partial batch, заміри затримки
│   ├── DATA.md                        Aurora: таблиця, індекс, Data API, пауза і пробудження
│   ├── DLQ.md                         черга недоставлених повідомлень, alarm, розбір
│   ├── NOSQL.md                       DynamoDB для сирих даних, порівняння з SQL
│   └── BLOB.md                        камера, S3, підписані URL
├── emulator/                          емулятор датчиків (Node.js 24 без залежностей)
│   ├── Dockerfile                     образ на node:24.22.0-bookworm-slim, USER node
│   ├── .env.example                   приклад конфігурації
│   ├── README.md                      запуск через npm і Docker, локальний приймач
│   └── src/
│       ├── index.mjs                  точка входу: розклади датчиків і камери, статистика, зупинка
│       ├── config.mjs                 читання і перевірка змінних середовища
│       ├── sensors.mjs                датчики: дрейф і аномальні викиди
│       ├── sender.mjs                 надсилання з обмеженням паралельності і повторами
│       ├── stats.mjs                  лічильники і рядок журналу
│       ├── camera.mjs                 кадр -> /uploads -> PUT у S3 -> /measurements
│       ├── png-frame.mjs              генерація PNG через node:zlib
│       ├── measurement-validation.mjs ті самі правила, що й JSON-схема API
│       ├── receiver.mjs               локальний приймач для перевірки без хмари
│       └── send-invalid.mjs           одне повідомлення, яке потрапить у DLQ
├── functions/src/                     код Lambda, один zip на всі функції
│   ├── processor/                     обробник черги
│   │   ├── index.mjs                  диспетчер за sensor_type, запис в Aurora і DynamoDB, batchItemFailures
│   │   ├── measurement.mjs            розбір і перевірка повідомлення
│   │   ├── insert-measurements.sql.mjs INSERT з delta і аномаліями, підрахунок вставлених рядків
│   │   └── handlers/                  temperature, humidity, illuminance, camera
│   ├── history/                       GET history: параметри, Aurora або DynamoDB, image_url
│   ├── uploads/                       POST /uploads: перевірка, ключ об'єкта, presigned PUT
│   ├── migrate/                       schema.sql і функція, що його застосовує
│   └── shared/                        Data API з повторами, DynamoDB, S3, HTTP-відповіді, журнал
└── terraform/                         уся інфраструктура
    ├── versions.tf                    провайдери і backend S3 (ключ lab3/terraform.tfstate)
    ├── providers.tf                   AWS provider з default_tags
    ├── variables.tf                   змінні з описами
    ├── network.tf                     VPC 10.3.0.0/16, приватні підмережі, SG бази
    ├── database.tf                    Aurora Serverless v2 з Data API
    ├── queue.tf                       SQS і DLQ
    ├── api.tf                         REST API, модель, інтеграції, API key, usage plan
    ├── lambda.tf                      функції, ролі, log groups, event source mapping, міграція
    ├── dynamodb.tf                    таблиця сирих вимірювань
    ├── s3.tf                          бакет кадрів камери
    ├── monitoring.tf                  SNS і alarm на DLQ
    ├── outputs.tf                     адреси, ключ, ARN
    └── terraform.tfvars.example       приклад alert_email
```

Збірка функцій - `terraform/build/functions.zip` (у `.gitignore`).

## Розгортання

Потрібні Terraform >= 1.16, AWS CLI з доступом до акаунта і S3-бакет для state з `infra/bootstrap`.

```powershell
cd lab3\terraform
Copy-Item terraform.tfvars.example terraform.tfvars
notepad terraform.tfvars
terraform init
terraform apply
```

У `terraform.tfvars` - email для листів від alarm (`alert_email`). Після `apply` прийде лист від SNS: підписку
треба підтвердити за посиланням. Створення Aurora займає ~7 хв; наприкінці Terraform сам викликає `migrate`, і
таблиця готова.

API key і адреси:

```powershell
terraform output -raw ingest_url
terraform output -raw api_key
```

Заповнити `.env` емулятора (файл у `.gitignore`):

```powershell
$url = terraform output -raw ingest_url
$key = terraform output -raw api_key
cd ..\emulator
Copy-Item .env.example .env
(Get-Content .env) -replace '^INGEST_URL=.*', "INGEST_URL=$url" -replace '^API_KEY=.*', "API_KEY=$key" | Set-Content .env
```

## Запуск емулятора

```powershell
cd lab3\emulator
npm start
```

Docker:

```powershell
docker build -t sensor-emulator .
docker run --rm --env-file .env sensor-emulator
```

Без хмари - з локальним приймачем (`npm run receiver`, деталі - [emulator/README.md](emulator/README.md)).
Повідомлення для DLQ - `npm run send-invalid`.

## Приклади запитів

```bash
URL=$(terraform -chdir=lab3/terraform output -raw ingest_url)
BASE=${URL%/measurements}
KEY=$(terraform -chdir=lab3/terraform output -raw api_key)
```

Вимірювання:

```bash
curl -X POST "$URL" -H "content-type: application/json" -H "x-api-key: $KEY" \
  -d '{"sensor_id":"temp-lviv-01","sensor_type":"temperature","value":3.25,"unit":"C","location":{"lat":49.8419,"lon":24.0315},"measured_at":"2026-12-12T18:00:01.000Z"}'
```

`202 {"messageId": "..."}`; без ключа - `403`, з невалідним тілом - `400` з описом.

Підписаний URL для кадру і завантаження:

```bash
curl -X POST "$BASE/uploads" -H "content-type: application/json" -H "x-api-key: $KEY" \
  -d '{"sensor_id":"cam-lviv-01","content_type":"image/png","size_bytes":80297}'
curl -X PUT "<upload_url>" -H "content-type: image/png" -H "if-none-match: *" --data-binary @frame.png
```

Історія з Aurora і з DynamoDB:

```bash
curl "$BASE/sensors/temp-lviv-01/history?limit=5" -H "x-api-key: $KEY"
curl "$BASE/sensors/temp-lviv-01/history?source=dynamodb&from=2026-12-12T18:58:00Z&to=2026-12-12T18:58:01Z&limit=1000" -H "x-api-key: $KEY"
curl "$BASE/sensors/cam-lviv-01/history?limit=1" -H "x-api-key: $KEY"
```

Для камери кожен запис містить `image_url` - підписане посилання на кадр на 10 хв.

## Видалення

```powershell
cd lab3\terraform
terraform destroy
```

Видаляє все, включно з базою (без фінального знімка), таблицею DynamoDB і бакетом з кадрами
(`force_destroy`). State лишається в S3-бакеті з `infra/bootstrap`.

## Документи

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) - схема конвеєра, компоненти, сценарії, вартість
- [docs/INGEST.md](docs/INGEST.md) - приймання даних у чергу (завдання 2)
- [docs/PROCESSING.md](docs/PROCESSING.md) - обробка функціями і заміри (завдання 3)
- [docs/DATA.md](docs/DATA.md) - збереження і читання історії (завдання 4)
- [docs/DLQ.md](docs/DLQ.md) - черга недоставлених повідомлень (бонус 5)
- [docs/NOSQL.md](docs/NOSQL.md) - нереляційна база для сирих даних (бонус 6)
- [docs/BLOB.md](docs/BLOB.md) - бінарні дані в об'єктному сховищі (бонус 7)
- [emulator/README.md](emulator/README.md) - емулятор і локальний приймач
