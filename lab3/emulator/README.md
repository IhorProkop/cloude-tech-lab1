# Емулятор датчиків

Node.js 24 без залежностей. Три датчики у Львові надсилають вимірювання окремими `POST`-запитами на адресу
приймача з заголовком `x-api-key`.

| Датчик | `sensor_type` | Одиниця | Координати | Базове значення | Аномалія |
| --- | --- | --- | --- | --- | --- |
| `temp-lviv-01` | `temperature` | `C` | 49.8419, 24.0315 | 3 C ± 5 | 62..85 або -60..-42 C |
| `hum-lviv-01` | `humidity` | `%` | 49.8327, 23.9421 | 78 % ± 12 | 104..130 або -15..-2 % |
| `lux-lviv-01` | `illuminance` | `lx` | 49.8484, 24.0222 | 18 000 lx ± 8 000 | 125 000..160 000 lx |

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
| `RUN_SECONDS` | 0 | скільки секунд працювати, 0 - до Ctrl+C |
| `STATS_INTERVAL_SECONDS` | 5 | як часто писати статистику |
| `ANOMALY_RATE` | 0.01 | імовірність аномального викиду для кожного вимірювання |
| `MAX_IN_FLIGHT_REQUESTS` | 50 | скільки запитів одночасно в дорозі |
| `RECEIVER_PORT` | 8080 | порт локального приймача |

Якщо інтервал поза 20-100 мс, не задано `INGEST_URL` чи `API_KEY` або значення не число, емулятор не стартує:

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

## Локальний приймач

`npm run receiver` запускає HTTP-сервер на `RECEIVER_PORT` (8080), який поводиться як API Gateway:

- `x-api-key` не дорівнює `API_KEY` з `.env` - `403 {"message":"Forbidden"}`;
- тіло перевіряється за тими самими правилами, що й JSON-схема в API Gateway (усі 6 полів, `sensor_type` з
  переліку, `value` - число, `unit` 1-16 символів, `lat` -90..90, `lon` -180..180, `measured_at` - ISO 8601 UTC
  із `Z`, зайві поля заборонені) - `400 {"message":"Invalid request body","errors":[...]}`;
- валідне тіло - `202 {"messageId":"<uuid>"}`.

Приймач раз на 5 с пише лічильники `accepted`, `rejected_400`, `rejected_403`, якщо вони змінились.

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
