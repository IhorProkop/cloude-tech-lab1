# Приймання вимірювань

Емулятор надсилає кожне вимірювання окремим `POST /measurements` на REST API в Amazon API Gateway. Шлюз
перевіряє ключ і тіло і сам, без жодної функції, кладе тіло в чергу Amazon SQS `cloude-tech-lab3-measurements`.
Відповідь `202 Accepted` означає лише «повідомлення в черзі», обробка відбувається пізніше
([PROCESSING.md](PROCESSING.md)).

```
емулятор --POST /v1/measurements, x-api-key--> API Gateway (REST, REGIONAL, stage v1)
                                                  |  1. API key + usage plan     -> 403 / 429
                                                  |  2. JSON-схема тіла          -> 400
                                                  |  3. SendMessage (IAM-роль)   -> 202 {"messageId"}
                                                  v
                                   SQS cloude-tech-lab3-measurements --(3 невдалі отримання)--> ...-measurements-dlq
```

Адреса - `terraform output -raw ingest_url`, ключ - `terraform output -raw api_key` (sensitive, у git не
потрапляє, емулятор бере його з `lab3/emulator/.env`).

## Схема повідомлення

| Поле | Тип | Обмеження | Приклад |
| --- | --- | --- | --- |
| `sensor_id` | рядок | 1-64 символи | `temp-lviv-01` |
| `sensor_type` | рядок | одне з `temperature`, `humidity`, `illuminance`, `camera` | `temperature` |
| `value` | число | будь-яке число (ціле чи дробове) | `3.27` |
| `unit` | рядок | 1-16 символів | `C` |
| `location` | об'єкт | `lat` -90..90 і `lon` -180..180, обидва обов'язкові числа, інших полів немає | `{"lat": 49.8419, "lon": 24.0315}` |
| `measured_at` | рядок | ISO 8601 в UTC із `Z`, до 6 знаків дробу секунди | `2026-12-12T17:39:54.262Z` |
| `object_key` | рядок | `^camera/`, до 512 символів; обов'язковий для `camera` і заборонений для інших типів (`oneOf`) | `camera/cam-lviv-01/2026/12/12/190933161-....png` |

Усі 6 полів обов'язкові (для камери ще `object_key`, див. [BLOB.md](BLOB.md)), інші поля заборонені (`additionalProperties: false`). Модель `Measurement` - JSON
Schema draft-04 (`lab3/terraform/api.tf`), шаблон для `measured_at`:

```
^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$
```

Чого схема свідомо не перевіряє: чи `unit` відповідає `sensor_type` і чи значення в межах норми. Це вже логіка
обробки: температура може прийти в `C`, `F` чи `K`, а значення поза нормою - це аномалія, яку треба зберегти,
а не відкинути.

## Приклад

```bash
URL=$(terraform -chdir=lab3/terraform output -raw ingest_url)
KEY=$(terraform -chdir=lab3/terraform output -raw api_key)

curl -i -X POST "$URL" \
  -H "content-type: application/json" \
  -H "x-api-key: $KEY" \
  -d '{"sensor_id":"temp-lviv-01","sensor_type":"temperature","value":3.25,"unit":"C","location":{"lat":49.8419,"lon":24.0315},"measured_at":"2026-12-12T18:00:01.000Z"}'
```

Відповіді (перевірено 12.12.2026):

| Запит | Код | Тіло |
| --- | --- | --- |
| валідний | `202` | `{"messageId": "de8319a3-059a-49c4-908c-2e677e7e69a8"}` |
| без `x-api-key` або з чужим ключем | `403` | `{"message":"Forbidden"}` |
| без `unit` | `400` | `{"message": "Invalid request body", "details": "[object has missing required properties ([\"unit\"])]"}` |
| `sensor_type: "pressure"` | `400` | `{"message": "Invalid request body", "details": "[instance value (\"pressure\") not found in enum (possible values: [\"temperature\",\"humidity\",\"illuminance\"])]"}` |
| `value: "80"` | `400` | `{"message": "Invalid request body", "details": "[instance type (string) does not match any allowed primitive type (allowed: [\"integer\",\"number\"])]"}` |
| зайве поле `x` | `400` | `{"message": "Invalid request body", "details": "[object instance has properties which are not allowed by the schema: [\"x\"]]"}` |
| `measured_at: "2026-12-12 18:00"` | `400` | `{"message": "Invalid request body", "details": "[ECMA 262 regex \"^[0-9]{4}-...Z$\" does not match input string \"2026-12-12 18:00\"]"}` |
| `unit` довжиною 25 | `400` | `{"message": "Invalid request body", "details": "[string \"percent-relative-humidity\" is too long (length: 25, maximum allowed: 16)]"}` |
| тіло `not json` | `400` | `{"message": "Invalid request body", "details": "[Unknown error parsing request body]"}` |
| `{}` | `400` | `... missing required properties ([\"location\",\"measured_at\",\"sensor_id\",\"sensor_type\",\"unit\",\"value\"])]` |
| `content-type: text/plain` | `415` | `{"message": "Unsupported Media Type"}` |
| перевищено usage plan | `429` | `{"message":"Too Many Requests"}` або `{"message":"Limit Exceeded"}` для квоти |

Усі тіла `400` - валідний JSON: `$context.error.validationErrorString` API Gateway уже повертає з екранованими
лапками (`\"unit\"`), тож шаблон `{"message": "...", "details": "$context.error.validationErrorString"}` не
ламає JSON. Перевірено на 9 різних невалідних тілах. Валідатор повідомляє лише першу знайдену помилку, а не всі.

## Що робить API Gateway

**Ключ і usage plan.** `POST /measurements` має `api_key_required = true`. Ключ `cloude-tech-lab3-emulator`
прив'язаний до usage plan зі stage `v1`:

| Параметр | Значення | Навіщо |
| --- | --- | --- |
| rate | 200 запитів/с | емулятор на мінімальних інтервалах 20 мс шле 3 x 50 = 150 запитів/с |
| burst | 400 | запас на сплески, коли таймери спрацьовують пачкою |
| quota | 500 000 на добу | захист від забутого емулятора: на 150 запитах/с квота закінчиться за ~55 хв |

Без ключа або з невідомим ключем шлюз відповідає `403` ще до валідації і до черги, перевищення - `429`.
Ключ API - це не автентифікація користувача, а ідентифікація клієнта для лімітів: він статичний, не має строку
дії і не несе підпису чи claims, як JWT. Для датчиків у реальній системі краще сертифікати (mTLS, як в AWS IoT
Core) або підписані запити SigV4 з тимчасовими обліковими даними.

**Валідація.** Request validator `validate-body` перевіряє тіло моделлю `Measurement` для `application/json`.
Інтеграція має `passthrough_behavior = NEVER` і шаблон лише для `application/json`, тому запит з іншим
`Content-Type` (без моделі) не проскочить у чергу неперевіреним, а отримає `415`. `application/json;
charset=utf-8` приймається.

**Пряма інтеграція в SQS.** Інтеграція типу `AWS` викликає `SendMessage` від імені ролі
`cloude-tech-lab3-apigw-sqs`, якій дозволено лише `sqs:SendMessage` на основну чергу. Використано JSON-протокол
SQS:

```
POST arn:aws:apigateway:eu-central-1:sqs:path/<account>/cloude-tech-lab3-measurements
Content-Type: application/x-amz-json-1.0
X-Amz-Target: AmazonSQS.SendMessage

{"QueueUrl": "<url>", "MessageBody": "$util.escapeJavaScript($input.body).replaceAll("\\'", "'")"}
```

- `$input.body` - сире тіло запиту, тож у черзі лежить рівно те, що надіслав клієнт. Перевірено тілом з
  апострофом, кирилицею, `°` і `/`: `Body` повідомлення в SQS побайтово дорівнює тілу запиту.
- `escapeJavaScript` потрібен, щоб тіло стало рядком усередині JSON. Він екранує `'` як `\'`, а це не
  валідна послідовність у JSON, тому `replaceAll` повертає звичайний апостроф.
- SQS на JSON-протоколі відповідає JSON `{"MD5OfMessageBody":"...","MessageId":"..."}` (видно в
  `aws apigateway test-invoke-method`). Старий query-протокол за замовчуванням повертає XML, тому обрано JSON.
  Шаблон відповіді: `{"messageId": $input.json('$.MessageId')}`, статус `202`.
- Якщо SQS повернула помилку (будь-який не 2xx), клієнт отримує `500 {"message": "Failed to enqueue
  measurement"}`, а емулятор повторює запит.

Trust policy ролі спочатку мала умову `aws:SourceAccount`. З нею API Gateway не міг взяти роль (`API Gateway
does not have permission to assume the provided role`): для ролі інтеграції він цей ключ не передає. Умову
прибрано, роль однаково може лише відправляти в одну чергу.

**Публікація.** `aws_api_gateway_deployment` має `triggers` з хешем усіх ресурсів API (ресурс, модель,
валідатор, метод, інтеграція, відповіді, gateway response), тож будь-яка зміна в Terraform створює новий
deployment, і stage `v1` переключається на нього (`create_before_destroy`).

## Черга

| Параметр | Основна | DLQ |
| --- | --- | --- |
| Ім'я | `cloude-tech-lab3-measurements` | `cloude-tech-lab3-measurements-dlq` |
| Тип | standard | standard |
| Visibility timeout | 180 с = 6 x timeout processor (30 с) | - |
| Long polling | 20 с | - |
| Зберігання | 4 доби | 14 діб |
| Шифрування | SSE-SQS | SSE-SQS |
| Redrive | після 3 отримань без видалення - у DLQ | `redrive_allow_policy`: бути DLQ лише для основної черги |

6 x timeout - рекомендація AWS для черги з Lambda: event source mapping може тримати пачку до 1 с
(`maximum_batching_window`) і повторювати виклик при throttling, тож повідомлення не повинно стати видимим, поки
його ще обробляє попередній виклик.

## Перевірка з емулятором

12.12.2026, 17:55:23-17:56:23 UTC, обробника ще немає, черга перед прогоном очищена (`purge-queue`). Три
датчики по 20 мс, 60 с:

```
final elapsed=60.1s generated=9003 sent=9003 accepted=9003 errors_4xx=0 errors_5xx=0 errors_network=0 unexpected_status=0 retries=0 in_flight=0 queued=0 rate=150.3/s avg_rate=149.9/s
```

`ApproximateNumberOfMessages` після прогону - 9003, `NotVisible` - 0: кожна відповідь `202` - рівно одне
повідомлення в черзі. Одночасно в дорозі було 5-8 запитів, тобто затримка до Франкфурта ~40-50 мс, і ліміт у
50 одночасних запитів далекий від вичерпання.

## Чому приймач нічого не обробляє

- **Швидка і стабільна відповідь.** Шлюз відповідає за десятки мілісекунд незалежно від того, чи спить база
  (Aurora з 0 ACU прокидається ~15 с) і скільки повідомлень уже чекає. Якби приймач писав у базу сам, кожна
  пауза бази означала б тайм-аути і втрачені вимірювання в емуляторі.
- **Вирівнювання навантаження.** Датчики шлють рівно 150 повідомлень/с, а обробник бере їх пачками по 10 з
  обмеженою паралельністю 5. Черга тримає надлишок, а база отримує рівномірний потік записів і обмежену
  кількість одночасних запитів.
- **Надійність.** Прийняте повідомлення зберігається в SQS до 4 діб. Якщо обробник падає або база недоступна,
  повідомлення повертається в чергу і буде оброблене пізніше, а «отруйне» після 3 спроб іде в DLQ.
- **Менше рухомих частин.** Немає функції-приймача: немає її холодного старту, ліміту одночасних виконань
  (ліміт акаунта - 10) і коду, який треба підтримувати. Ключ, ліміти і валідацію робить сам шлюз.
- **Розділення відповідальності.** Зміна логіки обробки (нові одиниці, пороги аномалій) не торкається
  публічного API, і навпаки.

Ціна - асинхронність: `202` не гарантує, що вимірювання буде збережене, а лише що воно в черзі. Невалідну за
змістом одиницю (`temperature` в `lx`) приймач пропустить, і помилку буде видно лише в журналі обробника.
