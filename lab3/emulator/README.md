# Емулятор датчиків

Node.js 24 без залежностей. Три датчики у Львові надсилають вимірювання окремими `POST`-запитами на адресу
приймача з заголовком `x-api-key`, а четвертий - камера - завантажує кадри в S3 за підписаним URL
([BLOB.md](../docs/BLOB.md)).

| Датчик | `sensor_type` | Одиниця | Координати | Базове значення | Аномалія |
| --- | --- | --- | --- | --- | --- |
| `temp-lviv-01` | `temperature` | `C` | 49.8419, 24.0315 | 3 C ± 5 | 62..85 або -60..-42 C |
| `hum-lviv-01` | `humidity` | `%` | 49.8327, 23.9421 | 78 % ± 12 | 104..130 або -15..-2 % |
| `lux-lviv-01` | `illuminance` | `lx` | 49.8484, 24.0222 | 18 000 lx ± 8 000 | 125 000..160 000 lx |
| `cam-lviv-01` | `camera` | `bytes` | 49.8397, 24.0297 | PNG 320x240, 73-86 КБ | - |

Значення змінюється плавним випадковим дрейфом навколо базового (крок 0.05 C, 0.15 %, 150 lx і слабке
притягання до базового значення). З імовірністю `ANOMALY_RATE` одне вимірювання - різкий викид за межі норми,
після якого датчик повертається до звичайного значення.

Тіло запиту:

```json
{
  "sensor_id": "temp-lviv-01",
  "sensor_type": "temperature",
  "value": 3.27,
  "unit": "C",
  "location": { "lat": 49.8419, "lon": 24.0315 },
  "measured_at": "2026-12-12T17:39:54.262Z"
}
```

`measured_at` - запланований час вимірювання в UTC з мілісекундами. Для одного датчика він завжди зростає, тож
пара `sensor_id` + `measured_at` унікальна.

## Конфігурація

Змінні середовища, приклад - `.env.example`. `npm start` читає `.env` з цієї теки, змінні з оточення мають
пріоритет над файлом.

| Змінна | Значення | Що робить |
| --- | --- | --- |
| `INGEST_URL` | `https://.../v1/measurements` | адреса приймача (`terraform output -raw ingest_url`) |
| `API_KEY` | рядок | ключ для заголовка `x-api-key` (`terraform output -raw api_key`) |
| `TEMPERATURE_INTERVAL_MS` | 20-100 | інтервал між вимірюваннями температури |
| `HUMIDITY_INTERVAL_MS` | 20-100 | інтервал для вологості |
| `ILLUMINANCE_INTERVAL_MS` | 20-100 | інтервал для освітленості |
| `CAMERA_INTERVAL_SECONDS` | 10-30 | інтервал між кадрами камери |
| `UPLOADS_URL` | необов'язково | адреса `POST /uploads`; за замовчуванням `INGEST_URL` з `/uploads` замість `/measurements` |
| `RUN_SECONDS` | 0 | скільки секунд працювати, 0 - до Ctrl+C |
| `STATS_INTERVAL_SECONDS` | 5 | як часто писати статистику |
| `ANOMALY_RATE` | 0.01 | імовірність аномального викиду для кожного вимірювання |
| `MAX_IN_FLIGHT_REQUESTS` | 50 | скільки запитів одночасно в дорозі |
| `RECEIVER_PORT` | 8080 | порт локального приймача |

Якщо інтервал датчика поза 20-100 мс, камери - поза 10-30 с, не задано `INGEST_URL` чи `API_KEY` або значення не число, емулятор не стартує:

```
Configuration error: TEMPERATURE_INTERVAL_MS must be between 20 and 100, got 10
```

## Як надсилає

- Кожен датчик має власний розклад: таймер не чекає на відповідь, а кладе вимірювання в чергу відправника.
  Якщо таймер спрацював пізно (на Windows точність таймерів ~15 мс), пропущені вимірювання створюються з
  тими часами, коли мали бути, тож середня частота точно відповідає інтервалу.
- Відправник тримає не більше `MAX_IN_FLIGHT_REQUESTS` запитів одночасно, решта чекає в пам'яті.
- На мережеву помилку, таймаут 10 с або відповідь 5xx - до 2 повторів з тим самим тілом (пауза 200 і 400 мс).
  4xx не повторюється: той самий запит знову отримає ту саму відмову.
- Перші 5 помилок кожного виду пишуться в stderr з кодом і тілом відповіді, далі лише рахуються.

## Камера

Кожні `CAMERA_INTERVAL_SECONDS` (`src/camera.mjs`):

1. `renderCameraFrame` (`src/png-frame.mjs`) генерує PNG 320x240 засобами `node:zlib` (`deflateSync`, `crc32`):
   небо, земля, «сонце», що зсувається з кожним кадром, і шум, тож кадри різні. Нестиснений кадр -
   230 640 байт, тобто завжди менше 1 МБ, і розмір ще раз перевіряється перед відправкою;
2. `POST /uploads` з `{sensor_id, content_type: "image/png", size_bytes}` - відповідь `{upload_url, object_key}`;
3. `PUT` байтів на `upload_url` з `Content-Type: image/png`, `Content-Length` і `If-None-Match: *`;
4. лише після `200` на `PUT` - `POST /measurements` з `sensor_type: "camera"`, `value` = розмір у байтах,
   `unit: "bytes"` і `object_key`.

Помилка на будь-якому кроці рахується окремо, наступні кроки для цього кадру не виконуються.

## Журнал

Кожні `STATS_INTERVAL_SECONDS` і при зупинці:

```
[2026-12-12T17:40:19.289Z] final elapsed=30.1s generated=4502 sent=4502 accepted=4502 errors_4xx=0 errors_5xx=0 errors_network=0 unexpected_status=0 retries=0 in_flight=0 queued=0 rate=150.0/s avg_rate=149.8/s
```

| Поле | Значення |
| --- | --- |
| `generated` | скільки вимірювань створили датчики |
| `sent` | скільки запитів завершено (після всіх повторів) |
| `accepted` | відповідь `202` |
| `errors_4xx`, `errors_5xx`, `errors_network` | остаточні помилки за видами |
| `unexpected_status` | інший код (наприклад, `200` замість `202`) |
| `retries` | скільки було повторів |
| `in_flight`, `queued` | запити в дорозі і в черзі відправника |
| `rate`, `avg_rate` | завершених запитів за секунду з минулого рядка і за весь час |

Камера пише окремий рядок:

```
[2026-12-12T19:09:37.847Z] final-camera frames=12 accepted=12 bytes_uploaded=993949 errors_upload_url=0 errors_put=0 errors_measurement=0 in_flight=0
```

`sent = accepted + errors_4xx + errors_5xx + errors_network + unexpected_status`. На Ctrl+C, SIGTERM або
після `RUN_SECONDS` таймери зупиняються, емулятор чекає до 20 с на незавершені запити і пише рядок `final`,
у якому `generated = sent`.

## Запуск через npm

```powershell
cd lab3\emulator
Copy-Item .env.example .env
npm start
```

## Запуск через Docker

```powershell
cd lab3\emulator
docker build -t sensor-emulator .
docker run --rm --env-file .env sensor-emulator
```

Образ на `node:24.22.0-bookworm-slim`, процес працює від користувача `node`. `docker stop` надсилає SIGTERM, і
емулятор так само дочікується запитів і пише підсумок. Значення в `.env` для `--env-file` пишуться без лапок.

## Невалідне повідомлення для DLQ

```powershell
npm run send-invalid
```

Надсилає через API одне вимірювання `temperature` з `unit: "lx"`: воно проходить JSON-схему, але обробник його
відхиляє, і після 3 спроб воно опиняється в DLQ ([DLQ.md](../docs/DLQ.md)). Друкує `messageId`.

## Локальний приймач

`npm run receiver` запускає HTTP-сервер на `RECEIVER_PORT` (8080), який поводиться як API Gateway:

- `x-api-key` не дорівнює `API_KEY` з `.env` - `403 {"message":"Forbidden"}`;
- тіло перевіряється за тими самими правилами, що й JSON-схема в API Gateway (усі 6 полів, `sensor_type` з
  переліку, `value` - число, `unit` 1-16 символів, `lat` -90..90, `lon` -180..180, `measured_at` - ISO 8601 UTC
  із `Z`, зайві поля заборонені) - `400 {"message":"Invalid request body","errors":[...]}`;
- валідне тіло - `202 {"messageId":"<uuid>"}`;
- `POST /uploads` перевіряє `sensor_id`, `content_type` (`image/png`, `image/jpeg`) і `size_bytes` (1..1 048 576)
  і видає `upload_url` на себе (`http://<host>/local-uploads/<token>`);
- `PUT` на цей URL приймається лише з тим самим `Content-Type`, тією самою довжиною і `If-None-Match: *`,
  інакше `403`; повторний `PUT` - `412`.

Приймач раз на 5 с пише лічильники `accepted`, `rejected_400`, `rejected_403`, `upload_urls`, `frames_stored`, `frames_rejected`, якщо вони змінились.

```powershell
npm run receiver
```

В іншому терміналі з `INGEST_URL=http://localhost:8080/measurements` в `.env`:

```powershell
npm start
```

З Docker контейнер звертається до приймача на хості через `host.docker.internal`:

```powershell
docker run --rm --env-file .env -e INGEST_URL=http://host.docker.internal:8080/measurements sensor-emulator
```

Перевірка 12.12.2026: 30 с з інтервалами 20 мс - `generated=4502 sent=4502 accepted=4502`, помилок 0,
150 запитів/с; приймач нарахував ті самі 4502. Docker-образ 15 с - 2253 з 2253.
