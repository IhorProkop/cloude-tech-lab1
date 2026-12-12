# Камера і бінарні дані в S3

Четвертий датчик - камера `cam-lviv-01`. Кожні `CAMERA_INTERVAL_SECONDS` (10-30 с) емулятор генерує PNG,
завантажує його напряму в S3 за підписаним URL і лише після успішного завантаження надсилає звичайне
вимірювання з ключем об'єкта. Через API Gateway, SQS, Lambda і бази проходить лише посилання, а не байти.

## Послідовність

```mermaid
sequenceDiagram
    autonumber
    participant E as Емулятор (камера)
    participant G as API Gateway
    participant U as Lambda upload-url
    participant S as S3 camera bucket
    participant Q as SQS measurements
    participant P as Lambda processor
    participant A as Aurora
    participant D as DynamoDB
    participant H as Lambda history
    participant C as Клієнт

    E->>G: POST /uploads {sensor_id, content_type, size_bytes}, x-api-key
    G->>U: AWS_PROXY
    U->>U: перевірка тіла, ключ camera/<sensor>/<yyyy>/<mm>/<dd>/<час>-<uuid>.png
    U-->>E: 200 {upload_url (PUT, 5 хв, підписані Content-Type, Content-Length, If-None-Match), object_key, expires_in}
    E->>S: PUT upload_url, Content-Type: image/png, Content-Length: N, If-None-Match: *, байти кадру
    S-->>E: 200 (інший тип чи розмір - 403, повторний PUT - 412)
    E->>G: POST /measurements {sensor_type: camera, value: N, unit: bytes, object_key}
    G->>Q: SendMessage (JSON-схема: object_key обов'язковий для camera)
    G-->>E: 202 {messageId}
    Q->>P: пачка повідомлень
    P->>S: HeadObject object_key
    S-->>P: існує, ContentLength = N, ContentType image/png
    P->>A: INSERT ... object_key
    P->>D: PutItem raw_body з object_key
    C->>G: GET /sensors/cam-lviv-01/history?source=aurora|dynamodb
    G->>H: AWS_PROXY
    H->>A: SELECT ... object_key (або Query в DynamoDB)
    H->>H: presigned GET на 10 хв для кожного object_key
    H-->>C: 200 [{..., object_key, image_url}]
    C->>S: GET image_url
    S-->>C: 200 image/png
```

## Компоненти

**S3-бакет** `cloude-tech-lab3-camera-018724217872` (`terraform/s3.tf`):

| Налаштування | Значення | Навіщо |
| --- | --- | --- |
| Block public access | усі 4 увімкнені | жодна політика чи ACL не зробить об'єкт публічним |
| Object ownership | `BucketOwnerEnforced` | ACL вимкнені, власник усіх об'єктів - акаунт бакета; доступ лише через IAM |
| Шифрування | SSE-S3 (`AES256`) | об'єкти шифруються на диску ключами S3 |
| Lifecycle | видаляти `camera/*` через 7 днів | кадри потрібні для перегляду недавньої історії, а не назавжди |
| `force_destroy` | `true` | `terraform destroy` видаляє бакет разом з об'єктами |

Доступу до об'єктів немає ні в кого, крім ролей функцій, і саме їхні права вкладаються в підписані URL:

| Роль | Дозволено |
| --- | --- |
| `cloude-tech-lab3-upload-url-function` | `s3:PutObject` на `camera/*` - підписати завантаження |
| `cloude-tech-lab3-processor-function` | `s3:GetObject` на `camera/*` (потрібен для `HeadObject`), `s3:ListBucket` з умовою `s3:prefix = camera/*` |
| `cloude-tech-lab3-history-function` | `s3:GetObject` на `camera/*` - підписати перегляд |

`s3:ListBucket` обробнику потрібен не для переліку: без нього S3 на `HeadObject` неіснуючого ключа відповідає
`403`, а не `404`, щоб не розкривати, чи є об'єкт. Першу спробу тестового повідомлення з неіснуючим ключем
обробник записав як `Unknown: UnknownError`; з `ListBucket` - `camera object ... does not exist`.

**Lambda `upload-url`** (`functions/src/uploads/`), `POST /uploads` за тим самим API Gateway і тим самим
API key:

| Поле | Правило | Інакше |
| --- | --- | --- |
| `sensor_id` | 1-64 символи: літери, цифри, `.`, `_`, `-` (стає частиною ключа об'єкта) | `400` |
| `content_type` | `image/png` або `image/jpeg` | `400` |
| `size_bytes` | ціле 1..1 048 576 | `400` |

Відповідь `200 {"upload_url": "...", "object_key": "camera/cam-lviv-01/2026/12/12/190505415-d6bfa255-....png", "expires_in": 300}`.

**Емулятор** (`emulator/src/camera.mjs`, `png-frame.mjs`): кадр 320x240 RGB генерується без залежностей
(`zlib.deflateSync` для IDAT, `zlib.crc32` для контрольних сум чанків): небо, земля і «сонце», яке зсувається
з кожним кадром, плюс шум, тож кадри різні (73-86 КБ). Нестиснений кадр - 320 x 240 x 3 + 240 = 230 640 байт, тож
навіть без стиснення він менший за 1 МБ, а `renderCameraFrame` ще й перевіряє розмір перед відправкою. Камера
має окремий рядок статистики:

```
[2026-12-12T19:09:37.847Z] final-camera frames=12 accepted=12 bytes_uploaded=993949 errors_upload_url=0 errors_put=0 errors_measurement=0 in_flight=0
```

Локальний приймач (`npm run receiver`) теж має `POST /uploads`: видає `upload_url` на себе
(`http://<host>/local-uploads/<token>`), приймає `PUT` лише з тим самим `Content-Type` і довжиною, що були в
запиті, інакше `403`, і пам'ятає збережені ключі.

**JSON-схема `POST /measurements`.** `sensor_type` тепер з `camera`, поле `object_key` - рядок з
`pattern: ^camera/` до 512 символів, обов'язкове лише для камери через `oneOf`:

```json
"oneOf": [
  { "properties": { "sensor_type": { "enum": ["camera"] } }, "required": ["object_key"] },
  { "properties": { "sensor_type": { "enum": ["temperature", "humidity", "illuminance"] } }, "not": { "required": ["object_key"] } }
]
```

Валідатор API Gateway (JSON Schema draft-04) `oneOf` і `not` підтримує: камера без `object_key` і температура з
`object_key` обидві отримують `400 [instance failed to match exactly one schema (matched 0 out of 2)]`. Опис
помилки загальний, тому обробник перевіряє те саме ще раз з точною причиною.

**База.** `schema.sql` оновлює наявну таблицю ідемпотентно: `ADD COLUMN IF NOT EXISTS object_key text`,
`DROP CONSTRAINT IF EXISTS` + `ADD CONSTRAINT` для `sensor_type` з `camera` і нове обмеження
`CHECK ((sensor_type = 'camera') = (object_key IS NOT NULL))`. Зміна файлу змінила SHA-256, Terraform
перевикликав `migrate`, і той повернув 15 колонок і 7 обмежень.

**Обробник** (`processor/handlers/camera.mjs`): `unit` лише `bytes`, `value` - ціле 1..1 048 576,
`object_key` має починатися з `camera/<sensor_id>/`, далі `HeadObject`: об'єкт існує, розмір не більший за
1 МБ і дорівнює `value`, `Content-Type` - `image/*`. Будь-яке порушення - помилка, повідомлення повертається в
чергу і після 3 спроб іде в DLQ (наприклад, якщо емулятор надіслав вимірювання, а завантаження не відбулося).
`normalized_value` - розмір у байтах, порогу стрибка і норми немає.

**Історія.** Для рядків камери з обох джерел відповідь містить `object_key` і `image_url` - presigned
`GET` на 10 хв:

```json
{"sensor_id":"cam-lviv-01","sensor_type":"camera","value":86007,"unit":"bytes","measured_at":"2026-12-12T19:09:27.849Z","object_key":"camera/cam-lviv-01/2026/12/12/190933161-a9d64481-bafa-4d9f-8bee-95adeda2b757.png","image_url":"https://cloude-tech-lab3-camera-018724217872.s3.eu-central-1.amazonaws.com/camera/cam-lviv-01/...png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=...&X-Amz-Date=...&X-Amz-Expires=600&X-Amz-Security-Token=...&X-Amz-Signature=...&X-Amz-SignedHeaders=host&x-id=GetObject", ...}
```

**`@aws-sdk/s3-request-presigner`.** Документація Lambda каже лише, що runtime містить «a specific minor version
of the AWS SDK for JavaScript v3», без переліку пакетів
([Node.js runtime](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html)). Перевірено на практиці:
у `nodejs24.x` (eu-central-1, `nodejs:24.mainline.v145`) імпорт працює, тож додавати залежність у zip не
довелося, і функції досі без `node_modules`.

## Перевірка

12.12.2026, емулятор 2 хв (19:07:37-19:09:37 UTC): 3 датчики по 20 мс і камера кожні 10 с.

| Перевірка | Результат |
| --- | --- |
| Кадри емулятора | 12 з 12 (`frames=12 accepted=12`, помилок 0), 993 949 байт |
| Об'єкти в S3 `camera/cam-lviv-01/` | 13 (12 з прогону + 1 з ручної перевірки), найбільший 86 115 байт |
| Рядки camera в Aurora | 13, усі з `object_key` |
| Елементи `cam-lviv-01` в DynamoDB | 13 |
| `GET history?source=aurora` і `source=dynamodb` для `cam-lviv-01` | `image_url` у кожному записі |
| `GET image_url` | `200`, `Content-Type: image/png`, `Content-Length: 86007`, файл - PNG 320x240 |
| Той самий `image_url` через 10 хв (видано ~19:15:10, перевірено 19:25:24) | `403 AccessDenied: Request has expired` для обох джерел |
| `PUT` на `upload_url` з тілом на 1 байт коротшим | `403` |
| `PUT` з `Content-Type: image/jpeg` замість `image/png` | `403` |
| `PUT` з правильними типом і розміром | `200` |
| Повторний `PUT` тим самим `upload_url` | `412 Precondition Failed` |
| `PUT` без `If-None-Match: *` | `403` |
| `POST /uploads` з `size_bytes: 2000000` | `400 {"message":"Invalid upload request","details":["size_bytes must be an integer from 1 to 1048576"]}` |
| `POST /uploads` з `content_type: image/gif` | `400` |
| `POST /uploads` без ключа | `403` |
| Вимірювання камери з неіснуючим `object_key` | 3 спроби з причиною `camera object ... does not exist`, далі DLQ |

`curl -I image_url` повертає `403`, і це очікувано: `-I` надсилає `HEAD`, а HTTP-метод входить у підпис, і URL
підписано для `GET`. Тому перевірка робиться `GET` з виводом лише заголовків: `curl -s -D - -o frame.png "$URL"`.

## Чому бінарні дані не передають через чергу і не зберігають у базі

- **Ліміти.** Повідомлення SQS - до 1 MiB: «The maximum is 1,048,576 bytes (1 MiB)»
  ([SQS message quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html)),
  причому бінарні дані в JSON довелося б кодувати в base64 (+33%), тобто кадр понад ~768 КБ уже не вліз би.
  Запит REST API Gateway - до 10 МБ
  ([REST API quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-execution-service-limits-table.html)),
  а відповідь Data API - до 1 МБ. В S3 одним `PUT` можна завантажити до 5 ГБ, а multipart upload - до 50 ТБ ([uploading objects](https://docs.aws.amazon.com/AmazonS3/latest/userguide/upload-objects.html)).
- **Ціна.** API Gateway, SQS і Lambda оплачуються за запити й тривалість, а великі тіла збільшують і те, й
  інше: SQS рахує кожні 64 КБ корисного навантаження як окремий запит («Each 64 KB chunk of a payload is billed as
  1 request», [SQS pricing](https://aws.amazon.com/sqs/pricing/)), тож 86-КБ кадр у черзі - це 2 запити на
  надсилання й отримання, а 1-МБ - 16; Data API так само рахує кожні 32 КБ як окремий запит
  ([Aurora pricing](https://aws.amazon.com/rds/aurora/pricing/)). `PUT` у S3 - один запит незалежно від розміру, і байти
  йдуть повз API Gateway і Lambda.
- **База.** Зберігання в Aurora - $0.119 за ГБ-місяць проти $0.0245 у S3 Standard (eu-central-1, AWS Price List
  API, `EUC1-Aurora:StorageUsage` і `EUC1-TimedStorage-ByteHrs`), тобто майже в 5 разів дорожче, кожен кадр роздуває таблицю, бекапи і
  знімки (база в 1000 разів більша при тих самих рядках), WAL і реплікацію. Читання історії тягнуло б мегабайти
  через Data API з його лімітом 1 МБ на відповідь, а `VACUUM` і кеш бази працювали б на картинках замість
  даних. Ключ об'єкта - 80 байт.
- **Навантаження і затримка.** Черга й обробник мають обробляти дрібні повідомлення швидко і пачками. Кадр
  займав би пам'ять функції, мережу і час на кожному кроці. Із S3 файл іде напряму від датчика в сховище, а
  обробник лише перевіряє `HeadObject` (кілька мілісекунд, без завантаження байтів).

Це патерн «claim check»: важке корисне навантаження лежить у сховищі, а по конвеєру йде квиток на нього.

## Що таке підписаний URL

Підписаний (presigned) URL - звичайний URL об'єкта S3 з параметрами підпису AWS Signature Version 4 у query
string. Його створює функція з власними обліковими даними (роль Lambda), не звертаючись до S3: SDK локально
рахує HMAC-SHA256 від канонічного запиту. Той, хто отримав URL, може виконати рівно цей запит без жодних
облікових даних AWS, а S3 перевіряє підпис так, ніби запит зробила сама роль.

Що підписано:

| | `upload_url` (PUT) | `image_url` (GET) |
| --- | --- | --- |
| Метод | `PUT` | `GET` |
| Бакет і ключ | конкретний `camera/<sensor>/.../<uuid>.png` | конкретний ключ з історії |
| Строк | `X-Amz-Expires=300` від `X-Amz-Date` | `X-Amz-Expires=600` |
| Підписані заголовки | `X-Amz-SignedHeaders=content-length;content-type;host;if-none-match` | `host` |
| Облікові дані | `X-Amz-Credential` і `X-Amz-Security-Token` ролі `upload-url` | ролі `history` |

Зміна будь-чого з підписаного (інший ключ, метод, тип, довжина, прострочений час) дає `403
SignatureDoesNotMatch` або `AccessDenied`. Права URL не можуть перевищувати права ролі: роль `upload-url` має
лише `s3:PutObject` на `camera/*`, тож навіть зламаний підпис не дав би читати чи видаляти. За документацією
URL діє до кінця строку, але не довше, ніж облікові дані, якими підписано: «The presigned URL expires when the
role session expires, even if you specify a longer expiration time»
([presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)).

## Чесно про «одноразовість»

Presigned URL не одноразовий: «You can use the presigned URL multiple times, up to the expiration date and time»
([presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)). Протягом 5
хвилин `upload_url` можна надіслати повторно, а `image_url` - відкривати скільки завгодно разів протягом 10
хвилин. Як це компенсується:

- **Запис лише один раз.** `upload_url` підписаний разом із заголовком `If-None-Match: *` (умовний запис S3):
  `PUT` проходить, лише якщо об'єкта з таким ключем ще немає. Перевірено: перший `PUT` - `200`, повторний тим
  самим URL - `412 Precondition Failed`, `PUT` без заголовка - `403`, бо він входить у підпис. Тобто URL можна
  використати повторно, але записати ним вдруге не вийде.
- **Унікальний ключ.** У ключі час до мілісекунд і UUID, тож URL дає доступ лише до одного нового об'єкта;
  перезаписати чужий кадр ним неможливо.
- **Короткий строк.** 5 хвилин на завантаження і 10 хвилин на перегляд: перехоплений URL швидко стає марним.
- **Фіксовані тип і розмір.** `Content-Type` і `Content-Length` підписані, тож записати можна лише файл того
  самого типу і рівно того самого розміру (до 1 МБ).
- **Перевірка в обробнику.** Вимірювання приймається, лише якщо об'єкт існує, розмір збігається з `value`, а тип
  - `image/*`.
- **Лише HTTPS і права ролі.** URL передається тільки через HTTPS-відповідь API з ключем, а роль, якою він
  підписаний, не має інших прав.

Що лишається: `image_url` - це посилання на читання на 10 хвилин, і кожен, кому його переслали, теж побачить
кадр. Обмежити це сильніше можна лише іншим механізмом - CloudFront з підписаними cookie, прив'язаними до сесії
користувача, або видачею кадру через функцію з авторизацією.