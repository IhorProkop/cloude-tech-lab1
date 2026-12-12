# Черга недоставлених повідомлень

Повідомлення, яке `cloude-tech-lab3-processor` не зміг обробити за 3 спроби, SQS переносить в окрему чергу
`cloude-tech-lab3-measurements-dlq`, а CloudWatch alarm надсилає лист. Решта потоку обробляється без зупинки.

## Налаштування

| Параметр | Значення | Де | Чому |
| --- | --- | --- | --- |
| `maxReceiveCount` | 3 | redrive policy основної черги (`queue.tf`) | тимчасовий збій (база прокидається, throttling) має 2 шанси на повтор, а постійна помилка не крутиться в черзі 4 доби |
| visibility timeout основної черги | 180 с | `queue.tf` | 6 x timeout функції (30 с), рекомендація AWS для Lambda з SQS; водночас це пауза між спробами |
| зберігання основної черги | 4 доби | `queue.tf` | запас, якщо обробник зупинено на вихідні |
| зберігання DLQ | 14 діб | `queue.tf` | максимум SQS: час, щоб розібрати повідомлення вручну. Вік повідомлення в DLQ рахується від первинного надсилання, тож 14 діб - це загальний строк від `POST` |
| `redrive_allow_policy` | `byQueue`, лише основна черга | `aws_sqs_queue_redrive_allow_policy` | DLQ не може стати DLQ для іншої, випадкової черги |
| alarm | `ApproximateNumberOfMessagesVisible` DLQ, Maximum за 60 с, `> 0`, 1 період | `monitoring.tf` | будь-яке повідомлення в DLQ - це втрачене вимірювання, тож поріг нуль, без накопичення |
| дії alarm | SNS `cloude-tech-lab3-alerts` і в ALARM, і в OK | `monitoring.tf` | лист «є проблема» і лист «DLQ розібрано» |
| `treat_missing_data` | `notBreaching` | `monitoring.tf` | SQS не шле метрики неактивної черги, і відсутність даних не повинна вмикати alarm |

Email для підписки - змінна `alert_email` з `lab3/terraform/terraform.tfvars` (у git лише
`terraform.tfvars.example`). SNS надсилає на цю адресу лист з посиланням: доки його не підтверджено, підписка
в стані `PendingConfirmation` і листів від alarm немає (стан alarm при цьому видно в CloudWatch).

Повідомлення, яке неможливо обробити, надсилає `npm run send-invalid` в емуляторі: `temperature` з
`unit: "lx"`. Воно проходить JSON-схему API Gateway (схема не перевіряє, чи одиниця відповідає типу) і падає
в обробнику.

## Демонстрація

12.12.2026, час UTC з журналів CloudWatch.

Перед демонстрацією в DLQ лежали 2 старі повідомлення з `unit: "lx"` (перевірка обробника з
[PROCESSING.md](PROCESSING.md)), тож alarm був в ALARM. Їх повернуто в основну чергу через
`start-message-move-task` (див. нижче), і вони пройшли ту саму дорогу ще раз разом з новим повідомленням.

```powershell
cd lab3\emulator
$env:TEMPERATURE_INTERVAL_MS=100; $env:HUMIDITY_INTERVAL_MS=100; $env:ILLUMINANCE_INTERVAL_MS=100; $env:RUN_SECONDS=540
npm start
npm run send-invalid
```

| Час | Подія |
| --- | --- |
| 18:43:22 | `start-message-move-task`: 2 повідомлення з DLQ повернуто в основну чергу, статус `COMPLETED` |
| 18:43:40 | емулятор стартував: 3 датчики по 100 мс, 30 повідомлень/с, 9 хв; у `measurements` 19 511 рядків |
| 18:43:49 | `send-invalid`: `HTTP 202 {"messageId": "ead9efc5-ea07-423d-8a16-94ceb63f1e39"}` |
| 18:43:50 | processor, спроба 1: `message-failed`, `receiveCount: 1`, `unit "lx" is not valid for temperature, expected C, F or K` |
| 18:46:27 | DLQ порожня -> alarm `ALARM -> OK` |
| 18:46:51 | спроба 2, `receiveCount: 2` |
| 18:49:50 | спроба 3, `receiveCount: 3` |
| ~18:52:50 | повідомлення знову стало видимим; SQS не віддає його вчетверте, а переносить у DLQ. `ApproximateNumberOfMessages` DLQ = 3 |
| 18:52:38 | емулятор зупинився: `generated=16203 sent=16203 accepted=16203`, помилок 0 |
| 18:52:45 | у `measurements` 35 714 рядків = 19 511 + 16 203 |
| 18:54 | точка метрики `ApproximateNumberOfMessagesVisible` DLQ = 3 (за 18:53 ще 0) |
| 18:56:27 | alarm `OK -> ALARM`, SNS надсилає лист |

Журнал processor для цього повідомлення (CloudWatch Logs, фільтр `{ $.messageId = "ead9efc5-..." }`):

```
{"time":"2026-12-12T18:43:50.263Z","event":"message-failed","messageId":"ead9efc5-ea07-423d-8a16-94ceb63f1e39","receiveCount":1,"reason":"unit \"lx\" is not valid for temperature, expected C, F or K","body":"{\"sensor_id\":\"invalid-unit-demo\",...}"}
{"time":"2026-12-12T18:46:51.181Z","event":"message-failed","messageId":"ead9efc5-ea07-423d-8a16-94ceb63f1e39","receiveCount":2,...}
{"time":"2026-12-12T18:49:50.508Z","event":"message-failed","messageId":"ead9efc5-ea07-423d-8a16-94ceb63f1e39","receiveCount":3,...}
```

Решта потоку не зупинялась: кількість рядків росла рівномірно ~30 за секунду (20 234 о 18:44:02, 24 150 о
18:46:13, 28 066 о 18:48:24, 31 986 о 18:50:34, 35 714 о 18:52:45), і після зупинки емулятора в базі рівно
стільки рядків, скільки API прийняв. Погане повідомлення щоразу потрапляло в пачку з валідними, і завдяки
`ReportBatchItemFailures` у чергу поверталося лише воно.

Історія alarm (`aws cloudwatch describe-alarm-history`):

```
2026-12-12T18:34:27Z  Alarm updated from INSUFFICIENT_DATA to ALARM   (створено з 2 старими повідомленнями в DLQ)
2026-12-12T18:46:27Z  Alarm updated from ALARM to OK
2026-12-12T18:56:27Z  Alarm updated from OK to ALARM
```

### Скільки часу до DLQ і чому

Від надсилання до DLQ - ~9 хвилин, тобто 3 x visibility timeout (180 с):

- спроба 1 - одразу (event source mapping тримає пачку до 1 с);
- функція повертає повідомлення в `batchItemFailures`, SQS його не видаляє, і воно лишається невидимим до
  кінця visibility timeout, відрахованого від моменту отримання - 180 с;
- так само після спроб 2 і 3. Коли повідомлення стає видимим вчетверте, `ApproximateReceiveCount` уже дорівнює
  `maxReceiveCount`, і SQS переносить його в DLQ замість доставки.

Ще ~3.5 хв проходить до листа: метрики SQS надходять у CloudWatch із запізненням (точка за 18:53 показувала 0,
хоча в DLQ уже було 3 повідомлення), а alarm оцінює хвилинну точку. Скоротити шлях до DLQ можна меншим
visibility timeout або `maxReceiveCount`, але тоді менше часу на тимчасові збої: пробудження бази триває ~17 с
([DATA.md](DATA.md)), а пауза між спробами має бути помітно довшою.

## Хто і як розбирає DLQ

Власник - той, хто відповідає за обробник (тут - автор лабораторної). Порядок:

1. **Лист від alarm** `cloude-tech-lab3-measurements-dlq-not-empty`: у DLQ щось є.
2. **Перегляд повідомлень.** `receive-message` з невеликим visibility timeout не видаляє повідомлення, лише
   ховає на цей час:

   ```bash
   aws sqs receive-message --queue-url "$(terraform output -raw dlq_url)" \
     --max-number-of-messages 10 --visibility-timeout 30 --attribute-names All
   ```

   `ApproximateReceiveCount`, `SentTimestamp` і `DeadLetterQueueSourceArn` показують, скільки разів і звідки
   прийшло повідомлення, а причину видно в журналі processor за `messageId`:
   `aws logs filter-log-events --log-group-name /aws/lambda/cloude-tech-lab3-processor --filter-pattern '{ $.event = "message-failed" }'`.
3. **Рішення:**
   - помилка в коді (наприклад, обробник не знав одиниці `°F`) - виправити код, `terraform apply`, повернути
     повідомлення;
   - помилка в даних від датчика - виправити датчик або емулятор, а повідомлення видалити
     (`aws sqs delete-message --receipt-handle ...`) або повернути, якщо обробник тепер його приймає;
   - тимчасовий збій (база була недоступна довше трьох спроб) - просто повернути.
4. **Повернення в основну чергу**:

   ```bash
   aws sqs start-message-move-task --source-arn <ARN DLQ>
   aws sqs list-message-move-tasks --source-arn <ARN DLQ>
   ```

   Без `--destination-arn` повідомлення повертаються в ту чергу, з якої прийшли. Швидкість можна обмежити
   `--max-number-of-messages-per-second` (до 500), одночасно на чергу - одна задача
   ([StartMessageMoveTask](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_StartMessageMoveTask.html),
   [DLQ redrive](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html)).

Перевірка 18:43:22: задача перенесла 2 з 2 (`COMPLETED 2 2`). Повернуті повідомлення отримали нові `messageId`
(`73fdf8fb-...`, `45984400-...`) і лічильник отримань з нуля: у журналі processor знову `receiveCount` 1, 2, 3
(18:43:43, 18:46:23, 18:49:23), і через ~9 хв вони знову опинились у DLQ. Так і має бути: код не змінювався,
одиниця `lx` для температури досі невалідна. У реальному розборі повернення роблять після виправлення.

## Чому не нескінченний повтор і не втрата

- **Нескінченний повтор** («отруйне» повідомлення без DLQ) повертався б у чергу кожні 180 с протягом 4 діб:
  ~1900 зайвих викликів функції на одне повідомлення, рядок `message-failed` у журналі кожні 3 хв і пачки, у
  яких завжди є невдача. При кількох таких повідомленнях вони займали б місце в пачках і паралельності, а
  справжні нові помилки губилися б у шумі журналу.
- **Втрата** (видалити повідомлення після першої невдачі) робить будь-який тимчасовий збій незворотним:
  вимірювання, яке не записалось, бо база прокидалась, зникло б назавжди, і ніхто про це не дізнався б.
- **DLQ** відділяє одне від іншого: тимчасові збої виправляються повторами, а те, що тричі не вдалося,
  зберігається 14 діб в окремій черзі, не заважає потоку, видиме через alarm і може бути повернуте після
  виправлення.
