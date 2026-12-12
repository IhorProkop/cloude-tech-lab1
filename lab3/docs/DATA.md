# Збереження і читання історії

Вимірювання зберігаються в Aurora Serverless v2 PostgreSQL 17.11 (кластер `cloude-tech-lab3-db`, база
`telemetry`). Функції `processor` і `history` працюють поза VPC і звертаються до бази лише через RDS Data API.

## Таблиця

`lab3/functions/src/migrate/schema.sql`:

| Колонка | Тип | Що зберігає |
| --- | --- | --- |
| `id` | `bigint` identity, PK | сурогатний ключ |
| `sensor_id` | `text`, 1-64 символи | ідентифікатор датчика |
| `sensor_type` | `text`, CHECK `temperature`, `humidity`, `illuminance`, `camera` | тип датчика |
| `value`, `unit` | `double precision`, `text` | значення і одиниця, як прийшли від датчика |
| `normalized_value`, `normalized_unit` | `double precision`, `text` | значення в базовій одиниці типу (C, %, lx) |
| `lat`, `lon` | `double precision`, CHECK -90..90 і -180..180 | координати |
| `measured_at` | `timestamptz` | час вимірювання від датчика |
| `received_at` | `timestamptz`, default `now()` | коли рядок записано |
| `delta` | `double precision`, null | різниця з попереднім збереженим вимірюванням датчика в базовій одиниці |
| `is_anomaly`, `anomaly_reason` | `boolean`, `text` | аномалія і причина (поза нормою, стрибок) |
| `object_key` | `text`, null | ключ кадру в S3 для `camera`; CHECK `(sensor_type = 'camera') = (object_key IS NOT NULL)` ([BLOB.md](BLOB.md)) |

`CONSTRAINT measurements_sensor_measured_at_key UNIQUE (sensor_id, measured_at)` - захист від дублів
(`ON CONFLICT ... DO NOTHING` в обробнику) і водночас індекс для історії.

Схему створює функція `cloude-tech-lab3-migrate`: Terraform викликає її через `aws_lambda_invocation` після
створення інстансу бази, вона виконує `CREATE TABLE IF NOT EXISTS` з `schema.sql` і повертає опис колонок і
обмежень. `input` і `triggers` містять SHA-256 від `schema.sql`, тож зміна файлу запускає міграцію знову.

Перевірка через `aws rds-data execute-statement`:

```
column_name      data_type                is_nullable column_default
id               bigint                   NO
sensor_id        text                     NO
sensor_type      text                     NO
value            double precision         NO
unit             text                     NO
normalized_value double precision         NO
normalized_unit  text                     NO
lat              double precision         NO
lon              double precision         NO
measured_at      timestamp with time zone NO
received_at      timestamp with time zone NO          now()
delta            double precision         YES
is_anomaly       boolean                  NO          false
anomaly_reason   text                     YES

measurements_pkey                   p PRIMARY KEY (id)
measurements_sensor_measured_at_key u UNIQUE (sensor_id, measured_at)
measurements_sensor_type_check      c CHECK ((sensor_type = ANY (ARRAY['temperature'::text, 'humidity'::text, 'illuminance'::text])))
measurements_sensor_id_check, measurements_lat_check, measurements_lon_check
```

### Одна таблиця з полем типу проти таблиці на тип

Обрано одну таблицю:

- **Однакова форма даних.** Кожне вимірювання - одне число з одиницею, координати і час. Окремі таблиці
  `temperature_measurements`, `humidity_measurements`, ... мали б ідентичні колонки.
- **Один запит історії.** `GET /sensors/{id}/history` не мусить знати тип датчика, щоб обрати таблицю, а
  запит «усі аномалії за годину по всіх датчиках» - один `SELECT` без `UNION ALL`.
- **Один запис пачки.** Обробник пише змішану пачку одним `BatchExecuteStatement` з одним SQL.
- **Новий тип** - значення в CHECK і модуль в обробнику, а не нова таблиця, індекс і міграція.

Окрема таблиця на тип краща, коли типи мають різні атрибути (камера - ключ об'єкта і розмір файлу, GPS - три
координати і швидкість) або дуже різні обсяги чи строки зберігання: тоді кожну таблицю можна індексувати,
партиціювати і чистити окремо, і CHECK на діапазон значень можна зробити суворим для кожного типу. Ціна -
`UNION ALL` для загальних запитів і зміна схеми на кожен тип. Проміжний варіант для різних атрибутів -
спільні колонки плюс `jsonb` з полями, специфічними для типу.

### Індекс

Унікальне обмеження створює B-tree індекс `(sensor_id, measured_at)`. Запит історії:

```sql
WHERE sensor_id = :sensor_id
  AND measured_at >= :from AND measured_at <= :to
ORDER BY measured_at DESC
LIMIT :limit
```

- рівність по першій колонці і діапазон по другій - рівно той порядок, у якому впорядкований індекс:
  PostgreSQL знаходить початок діапазону для датчика і читає лише його рядки;
- `ORDER BY measured_at DESC` збігається з порядком індексу у зворотному напрямку (backward index scan), тож
  сортування немає, а `LIMIT 100` зупиняє читання після 100 рядків незалежно від розміру діапазону;
- той самий індекс потрібен обробнику: `ON CONFLICT (sensor_id, measured_at)` і пошук попереднього
  вимірювання датчика для `delta` (`measured_at < :new ORDER BY measured_at DESC LIMIT 1`).

Індекс `(measured_at)` чи `(sensor_id)` окремо гірший: перший читав би всі датчики за період, другий - усю
історію датчика з подальшим сортуванням. Для запитів по всіх датчиках за часом (наприклад, аномалії за годину)
знадобився б ще індекс по `measured_at`, але таких запитів у API немає.

## Запит історії

`GET /sensors/{sensor_id}/history` - той самий API Gateway і той самий API key, що й приймач, інтеграція
`AWS_PROXY` у функцію `cloude-tech-lab3-history`.

| Параметр | Значення | За замовчуванням |
| --- | --- | --- |
| `from` | ISO 8601 з часовою зоною (`2026-12-12T18:00:00Z`, `...+02:00`) | `to` мінус 1 година |
| `to` | ISO 8601 з часовою зоною | зараз |
| `limit` | ціле 1..1000 | 100 |

Без `from` і `to` - остання година. Межі включні. `+` у часовій зоні треба кодувати як `%2B`, але якщо його
передали як є і він став пробілом, функція поверне його назад.

```bash
BASE=$(terraform -chdir=lab3/terraform output -raw ingest_url); BASE=${BASE%/measurements}
KEY=$(terraform -chdir=lab3/terraform output -raw api_key)

curl "$BASE/sensors/temp-lviv-01/history?limit=2" -H "x-api-key: $KEY"
curl "$BASE/sensors/hum-lviv-01/history?from=2026-12-12T18:13:00Z&to=2026-12-12T18:15:00Z&limit=1000" -H "x-api-key: $KEY"
```

`200`, від нових до старих:

```json
[
  {
    "sensor_id": "temp-lviv-01",
    "sensor_type": "temperature",
    "value": 3.06,
    "unit": "C",
    "normalized_value": 3.06,
    "normalized_unit": "C",
    "location": { "lat": 49.8419, "lon": 24.0315 },
    "measured_at": "2026-12-12T18:16:29.266Z",
    "delta": -0.05,
    "is_anomaly": false,
    "anomaly_reason": null
  },
  {
    "sensor_id": "temp-lviv-01",
    "sensor_type": "temperature",
    "value": 3.07,
    "unit": "C",
    "normalized_value": 3.07,
    "normalized_unit": "C",
    "location": { "lat": 49.8419, "lon": 24.0315 },
    "measured_at": "2026-12-12T18:16:29.246Z",
    "delta": -0.04,
    "is_anomaly": false,
    "anomaly_reason": null
  }
]
```

Аномалія (викид і стрибок у тому самому вимірюванні, потім стрибок назад):

```json
{"sensor_id":"hum-lviv-01","value":114.8,"unit":"%","measured_at":"2026-12-12T18:14:33.438Z","delta":36.8,"is_anomaly":true,"anomaly_reason":"humidity 114.8 % outside normal range 0..100 %; jump of 36.800 % exceeds 10 %"}
{"sensor_id":"hum-lviv-01","value":77.7,"unit":"%","measured_at":"2026-12-12T18:14:30.598Z","delta":91.4,"is_anomaly":true,"anomaly_reason":"jump of 91.400 % exceeds 10 %"}
```

Помилки:

| Запит | Відповідь |
| --- | --- |
| `from` пізніше за `to` | `400 {"message": "Invalid history query", "details": "from (2026-12-12T18:00:00.000Z) must not be later than to (2026-12-12T17:00:00.000Z)"}` |
| `limit=0`, `limit=5000`, `limit=abc` | `400 {"message": "Invalid history query", "details": "limit must be an integer from 1 to 1000, got 0"}` |
| `from=yesterday` | `400 {"message": "Invalid history query", "details": "from must be an ISO 8601 timestamp with a time zone, ..."}` |
| датчик без даних | `200 []` |
| без `x-api-key` | `403 {"message": "Forbidden"}` |
| база прокидається довше ~20 с | `503 {"message": "Database is resuming, retry in a few seconds"}`, `Retry-After: 5` |

Перевірка 12.12.2026: для `temp-lviv-01`, `hum-lviv-01`, `lux-lviv-01` без параметрів - по 100 записів у
зворотному хронологічному порядку; `limit=5` - 5; `limit=1000` - 1000; вікно в 1 с - 50 записів (датчик
кожні 20 мс). Відразу після `terraform apply` кілька запитів отримали `403 {"message":"Missing Authentication
Token"}` - так API Gateway відповідає на маршрут, якого ще немає в розгорнутій версії; через ~30 с новий
deployment поширився і всі запити проходили.

## Як функції підключаються до бази

```
Lambda (поза VPC) --HTTPS, SigV4--> RDS Data API (rds-data.eu-central-1.amazonaws.com)
                                        | 1. IAM: rds-data:ExecuteStatement на ARN кластера
                                        | 2. GetSecretValue секрету від імені функції
                                        v
                                    Aurora (приватні підмережі, без IGW і NAT) <- пул з'єднань Data API
```

- Функція не тримає з'єднань і не знає пароля. Вона викликає `ExecuteStatement` / `BatchExecuteStatement`
  з AWS SDK v3 (`@aws-sdk/client-rds-data` з runtime), передаючи ARN кластера, ARN секрету і назву бази
  (змінні середовища `DB_CLUSTER_ARN`, `DB_SECRET_ARN`, `DB_NAME` з Terraform).
- Доступ контролює IAM: роль `history` має лише `rds-data:ExecuteStatement` на цей кластер і
  `secretsmanager:GetSecretValue` на цей секрет; роль `processor` ще й `BatchExecuteStatement`.
- Секрет - той, що створює сама RDS (`manage_master_user_password = true`): пароль генерує і ротує AWS, у
  Terraform state і в коді його немає. Data API з ним працює без додаткових налаштувань, тож власний секрет не
  знадобився.
- База в приватних підмережах `10.3.1.0/24` і `10.3.2.0/24` без internet gateway і NAT. Security group бази
  без вхідних правил: Data API ходить до кластера власним каналом AWS, а не через мережу VPC, тож правила для
  нього не потрібні (перевірено: усі запити проходять з порожньою SG). Підключитися до бази звичайним клієнтом
  `psql` з інтернету неможливо.

## Чому з'єднання - обмеження для serverless-функцій

PostgreSQL на кожне з'єднання створює окремий процес з кількома МБ пам'яті, а `max_connections` залежить від
пам'яті інстансу (для Aurora Serverless v2 - від максимуму ACU, при 2 ACU це кілька сотень). Звичайний
застосунок тримає невеликий пул з'єднань і використовує його для тисяч запитів.

З функціями інакше:

- кожне середовище виконання Lambda - окремий процес зі своїм з'єднанням; при масштабуванні до сотень
  одночасних виконань це сотні з'єднань, а пул усередині однієї функції не допомагає, бо кожен екземпляр
  обробляє лише один запит за раз;
- з'єднання відкривається на холодному старті (TCP, TLS, автентифікація - десятки мілісекунд) і живе, поки
  середовище не знищать, навіть якщо воно простоює;
- при сплеску база вичерпує `max_connections`, нові виклики падають з `too many connections`, а повтори
  створюють ще більше з'єднань;
- функціям для прямого з'єднання потрібен доступ у VPC бази: ENI в підмережах і NAT для решти інтернету.

Рішення:

| Рішення | Як працює | Ціна |
| --- | --- | --- |
| RDS Proxy | керований пул між функціями і базою, мультиплексує тисячі клієнтських з'єднань у невелику кількість серверних, автентифікація через IAM | функції у VPC, погодинна оплата за vCPU бази (для Serverless v2 - мінімум за 8 ACU), не дає базі стати на паузу, поки тримає з'єднання |
| RDS Data API | HTTP API, з'єднаннями керує AWS, функція робить лише HTTPS-запити | ліміти розміру відповіді (1 МБ) і типів (немає `INTERVAL`, `"char"`), трохи вища затримка на запит, оплата за запити понад безкоштовний рівень |
| обмеження паралельності | `maximum_concurrency` у mapping, reserved concurrency функції | повільніша обробка при сплеску, черга росте |
| пул у коді | одне з'єднання поза обробником, повторне використання між викликами | не вирішує проблему кількості екземплярів |

Обрано Data API:

- функції не потребують VPC: немає ENI, NAT ($0.052 за годину в eu-central-1, ~$38 на місяць плюс трафік, за AWS Price List API, `EUC1-NatGateway-Hours`) і VPC endpoints,
  холодний старт швидший;
- не треба зберігати і передавати пароль: доступ - IAM-політика на конкретний кластер і секрет;
- база може стати на паузу при 0 ACU: Data API не тримає з'єднань, а RDS Proxy тримав би;
- кількість з'єднань не залежить від кількості функцій. Під час 60-секундного прогону з 5 одночасними
  обробниками `DatabaseConnections` не перевищував 5.

Додатково обробник обмежений `maximum_concurrency = 5`. Під час 60-секундного прогону на 150 вимірюваннях/с
Aurora піднялася до максимуму 2 ACU з CPU до 100% - тобто вузьке місце тут сама база, а не з'єднання, і
більша паралельність функцій лише збільшила б чергу запитів до неї.

## Мінімум 0 ACU: пауза і пробудження

Кластер має `min_capacity = 0`, `max_capacity = 2`, `seconds_until_auto_pause = 3600`:

- **Пауза.** Якщо годину немає з'єднань, Aurora зупиняє обчислення і рахує лише зберігання. Data API
  закриває свої з'єднання, тож він паузі не заважає.
- **Пробудження.** Перший запит до паузованої бази Data API відхиляє з `DatabaseResumingException` і запускає
  пробудження. За документацією AWS воно зазвичай займає ~15 с, а після паузи довше доби - 30 с і більше
  ([Aurora Serverless v2 auto-pause](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html)).
- **Повтори.** Спільний клієнт `shared/data-api.mjs` на `DatabaseResumingException` (а також
  `DatabaseUnavailableException` і старі повідомлення `Communications link failure`) повторює той самий запит
  з паузами 0.5, 1, 1.5, 2, 3, 3, 4, 5 с - загалом ~20 с - і пише в журнал `database-waking-up`.
- **Обробник.** Timeout 30 с вміщує ~20 с повторів. Якщо база не встигла, запис пачки падає, усі валідні
  повідомлення повертаються в чергу і будуть оброблені через visibility timeout (180 с), коли база вже
  прокинеться. Втрат немає, лише затримка.
- **Історія.** API Gateway чекає на функцію до 29 с. Якщо база не прокинулась за ~20 с, функція відповідає
  `503` з `Retry-After: 5`, а не тримає клієнта до тайм-ауту шлюзу.

### Замір пробудження

12.12.2026. Щоб не чекати годину, поріг паузи тимчасово знижено до мінімально дозволених 300 с
(`terraform apply -var=db_seconds_until_auto_pause=300`, потім знову 3600 звичайним `apply`). Останнє з'єднання
закрилось ~18:33 UTC, о 18:38 `ServerlessDatabaseCapacity` = 0 ACU.

Один запит історії до паузованої бази (`curl -w %{time_total}`, час з журналу Lambda):

| Час, UTC | Подія |
| --- | --- |
| 18:39:30.6 | запит дійшов до функції (холодний старт, `Init Duration` 232 мс) |
| 18:39:35.0 | `database-waking-up`, спроба 1, `DatabaseResumingException` через 3.8 с від початку |
| 18:39:42.2 | `database-waking-up`, спроба 2, через 11.0 с (сам виклик Data API чекав ~6.7 с) |
| 18:39:45.4 | `database-waking-up`, спроба 3, через 14.2 с |
| 18:39:48.4 | `history-served`, 3 рядки, `durationMs` 17 170 |

На клієнті - `HTTP 200 total=17.69s`. Наступний запит до вже теплої бази - 0.23 с (у функції 103 мс). Журнал
функції:

```
{"event":"database-waking-up","error":"DatabaseResumingException","attempt":1,"waitMs":500,"elapsedMs":3803}
{"event":"database-waking-up","error":"DatabaseResumingException","attempt":2,"waitMs":1000,"elapsedMs":11021}
{"event":"database-waking-up","error":"DatabaseResumingException","attempt":3,"waitMs":1500,"elapsedMs":14167}
{"event":"history-served","sensorId":"temp-lviv-01","limit":3,"rows":3,"durationMs":17170}
```

Висновок: пробудження ~17 с, у межах документованих ~15 с плюс холодний старт функції. Data API не тримає
виклик до кінця пробудження, а відповідає винятком за 3-7 с, тож повтори справді потрібні. Бюджету повторів
~20 с вистачило з запасом у 3 спроби, а 29 с API Gateway - ні на мить не були під загрозою. Після паузи довше
доби (за документацією 30 с і більше) історія відповість `503` з `Retry-After`, а обробник поверне пачку в
чергу.

Ціна паузи - перший запит після години простою чекає ~17 с. Для демонстрації це прийнятно, а економія велика:
0.5 ACU постійно - 0.5 x 730 год x $0.14 = ~$51 на місяць (ціна ACU-години Aurora PostgreSQL Serverless v2 в eu-central-1, AWS Price List API, `EUC1-Aurora:ServerlessV2Usage`), при паузі платиться лише за зберігання і хвилини роботи.
