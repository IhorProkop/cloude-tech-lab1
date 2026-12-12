# Сирі вимірювання в DynamoDB

Крім Aurora, обробник зберігає кожне валідне вимірювання в первинному вигляді в DynamoDB-таблиці
`cloude-tech-lab3-raw-measurements`. Запит історії вміє читати з обох баз (`source=aurora|dynamodb`).

## Таблиця

`lab3/terraform/dynamodb.tf`:

| Параметр | Значення |
| --- | --- |
| Режим оплати | `PAY_PER_REQUEST` (on-demand) |
| Ключ розділу (partition key) | `sensor_id`, рядок |
| Ключ сортування (sort key) | `measured_at`, рядок |
| TTL | атрибут `expires_at`, 30 діб від запису |
| Шифрування | за замовчуванням (ключ, яким володіє AWS) |

Елемент:

| Атрибут | Приклад | Що це |
| --- | --- | --- |
| `sensor_id` | `temp-lviv-01` | ключ розділу |
| `measured_at` | `2026-12-12T18:58:53.228Z` | ключ сортування, канонічний ISO 8601 UTC: `new Date(measured_at).toISOString()`, рівно 3 знаки мілісекунд і `Z` |
| `sensor_type` | `temperature` | для читання без розбору тіла |
| `raw_body` | `{"sensor_id":"temp-lviv-01",...}` | тіло повідомлення SQS байт у байт, як його надіслав датчик |
| `received_at` | `2026-12-12T18:58:59.600Z` | коли обробник записав елемент |
| `expires_at` | `1799693939` | Unix-час у секундах, після якого TTL видалить елемент |

Чому `measured_at` канонізується: DynamoDB порівнює рядкові ключі побайтово. `2026-12-12T18:58:53.2Z` і
`2026-12-12T18:58:53.228Z` - різні рядки, і перший опинився б після другого, хоча за часом раніше.
`toISOString()` завжди дає однакову довжину і формат, тож лексикографічний порядок збігається з хронологічним, а
`BETWEEN` за рядками означає діапазон часу. Ціна: час з мікросекундами обрізається до мілісекунд, і два
вимірювання датчика в межах однієї мілісекунди в DynamoDB злилися б в одне (в Aurora `timestamptz` зберігає
мікросекунди). Емулятор шле мілісекунди, тож тут цього немає.

TTL: «DynamoDB automatically deletes expired items within a few days of their expiration time, without
consuming write throughput» ([TTL](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html)).
Атрибут має бути числом у секундах Unix-часу, інакше TTL його ігнорує. Сирі дані потрібні для розбору
інцидентів і повторної обробки, а не назавжди, тож 30 діб, і видалення безкоштовне.

## Запис

Обробник (`processor/index.mjs`, `shared/raw-store.mjs`) для кожного валідного повідомлення пачки паралельно з
транзакцією в Aurora робить `PutItem`:

```js
new PutItemCommand({
  TableName: 'cloude-tech-lab3-raw-measurements',
  Item: { sensor_id, measured_at, sensor_type, raw_body, received_at, expires_at },
  ConditionExpression: 'attribute_not_exists(sensor_id)',
})
```

- Умова `attribute_not_exists(sensor_id)` спрацьовує лише тоді, коли елемента з таким самим ключем
  (`sensor_id`, `measured_at`) ще немає. Повторна доставка отримує `ConditionalCheckFailedException`, і обробник
  рахує її як `dynamodb.duplicates`, а не як помилку. Без умови `PutItem` мовчки перезаписав би елемент
  (теж ідемпотентно за ключем, але з новим `received_at`, і дубль не було б видно).
- Невалідні повідомлення (помилка розбору чи одиниці) не пишуться нікуди.
- Якщо впала Aurora - у `batchItemFailures` ідуть усі валідні повідомлення пачки; якщо впав `PutItem` - лише
  це повідомлення. Повтор безпечний: в Aurora - `ON CONFLICT DO NOTHING`, в DynamoDB - умова на ключ.
- Журнал пачки показує обидві бази окремо:

```json
{"event":"batch-processed","received":10,"valid":10,"failed":0,"aurora":{"stored":10,"duplicates":0,"anomalies":0,"failed":0},"dynamodb":{"stored":10,"duplicates":0,"failed":0},"byType":{"temperature":{"valid":2,"auroraStored":2,"anomalies":0,"dynamodbStored":2},...}}
```

Права: роль processor має лише `dynamodb:PutItem`, роль history - лише `dynamodb:Query`, обидві на цю таблицю.

## Перевірка

12.12.2026, емулятор 60 с з інтервалами 20 мс (18:57:53-18:58:54 UTC):

| | Aurora | DynamoDB |
| --- | --- | --- |
| Записано за журналом processor | 9 001 | 9 001 |
| Дублікатів / помилок | 0 / 0 | 0 / 0 |
| `temp-lviv-01` у вікні прогону | 3 001 | 3 001 |
| `hum-lviv-01` | 3 000 | 3 000 |
| `lux-lviv-01` | 3 000 | 3 000 |

Кількість в DynamoDB - `aws dynamodb query --select COUNT --key-condition-expression 'sensor_id = :s AND
measured_at BETWEEN :f AND :t'`, в Aurora - `SELECT count(*) ... WHERE sensor_id = ... AND measured_at BETWEEN
...` через `aws rds-data execute-statement`.

Дубль: те саме тіло `dup-nosql-01` надіслано двічі (два різні `messageId`). В Aurora 1 рядок, в DynamoDB 1
елемент; журнал другої пачки - `"aurora":{"stored":0,"duplicates":1,...},"dynamodb":{"stored":0,"duplicates":1,...}`.

Історія з `source=dynamodb`: без параметрів - 100 останніх від нових до старих; `limit=5` - 5; `limit=1000` -
1000 (кілька сторінок `Query`, у функції 286 мс); вікно в 1 с - 50 записів, ті самі, що з Aurora; `from > to`
і `source=mongo` - `400`; невідомий датчик - `[]`; без ключа - `403`.

## Запит історії в SQL і в DynamoDB

Aurora (`history/index.mjs`):

```sql
SELECT sensor_id, sensor_type, value, unit, normalized_value, normalized_unit, lat, lon,
       measured_at, delta, is_anomaly, anomaly_reason
  FROM measurements
 WHERE sensor_id = :sensor_id
   AND measured_at >= :from AND measured_at <= :to
 ORDER BY measured_at DESC
 LIMIT :limit
```

DynamoDB (`shared/raw-store.mjs`):

```js
new QueryCommand({
  TableName: 'cloude-tech-lab3-raw-measurements',
  KeyConditionExpression: 'sensor_id = :sensor_id AND measured_at BETWEEN :from AND :to',
  ExpressionAttributeValues: { ':sensor_id': { S: 'temp-lviv-01' }, ':from': { S: '2026-12-12T18:58:00.000Z' }, ':to': { S: '2026-12-12T18:58:01.000Z' } },
  ScanIndexForward: false,
  Limit: 100,
})
```

```bash
curl "$BASE/sensors/temp-lviv-01/history?source=dynamodb&limit=1" -H "x-api-key: $KEY"
```

```json
[{"sensor_id":"temp-lviv-01","sensor_type":"temperature","value":2.35,"unit":"C","normalized_value":null,"normalized_unit":null,"location":{"lat":49.8419,"lon":24.0315},"measured_at":"2026-12-12T18:58:53.228Z","delta":null,"is_anomaly":null,"anomaly_reason":null,"received_at":"2026-12-12T18:58:59.600Z","raw_body":"{\"sensor_id\":\"temp-lviv-01\",...}"}]
```

Обидва запити роблять одне й те саме: знаходять датчик і читають діапазон часу у зворотному порядку. В Aurora це
B-tree індекс `(sensor_id, measured_at)` і backward index scan, у DynamoDB - розділ за `sensor_id` і елементи,
вже відсортовані за `measured_at` (`ScanIndexForward: false` - читання з кінця). Відповідь DynamoDB має ту саму
форму, але `normalized_value`, `delta`, `is_anomaly` - `null`: це сире сховище, обробки в ньому немає. Натомість
є `received_at` і `raw_body`.

Час у функції history для того самого вікна в 1 с (50 записів): DynamoDB - 15 мс, Aurora через Data API - 153 мс.
Різниця - це HTTP-виклик Data API і SQL-рушій проти прямого читання розділу.

Одна відмінність у межах: `Query` повертає не більше 1 МБ за виклик
([Query pagination](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Query.Pagination.html)), тож
функція продовжує з `LastEvaluatedKey`, доки не набере `limit`. Data API обмежує відповідь 1 МБ інакше - одним
запитом, тож для Aurora `limit` 1000 при ~300 байтах на рядок вміщується.

## Що зручно в одній базі і дороге чи неможливе в іншій

| Запит | Aurora (SQL) | DynamoDB |
| --- | --- | --- |
| Історія датчика за період | індекс `(sensor_id, measured_at)` | `Query` за ключем - для цього таблицю й проєктували |
| Середнє, мінімум, максимум по всіх датчиках за годину | `SELECT sensor_type, avg(normalized_value) ... GROUP BY sensor_type` | агрегатів немає: `Scan` усієї таблиці (оплата за кожен прочитаний елемент) і підрахунок у коді, або заздалегідь рахувати агрегати при записі (Streams + Lambda) |
| Усі аномалії за останню годину | `WHERE is_anomaly AND measured_at > now() - interval '1 hour'` (з індексом по `measured_at` - дешево) | ключ - `sensor_id`, тож або `Scan` з фільтром (читає і оплачує все), або окремий GSI з ключем на кшталт `anomaly_day` |
| Join з довідником датчиків (місто, власник) | `JOIN sensors USING (sensor_id)` | немає join: денормалізувати атрибути в кожен елемент або робити другий запит у коді |
| Зміна схеми, нове поле | `ALTER TABLE` і міграція | нічого не треба: елементи без схеми, нові атрибути пишуться відразу |
| Масштабування запису | один writer-інстанс; більше записів - більше ACU, межа - максимум ACU і один вузол | розділи за `sensor_id` розподіляються між серверами автоматично, on-demand без планування потужності |
| Видалення старих даних | `DELETE ... WHERE measured_at < ...` - навантажує базу, плюс `VACUUM` | TTL: безкоштовно, у фоні |
| Транзакції, обмеження | `UNIQUE`, `CHECK`, транзакція на пачку | умовний запис на один елемент, `TransactWriteItems` до 100 елементів |
| Нормалізація, `delta`, аномалії | рахуються в SQL під час вставки (`LATERAL` до попереднього рядка) | треба читати попередній елемент окремим запитом перед записом |

Висновок з таблиці: SQL зручний для запитів «по всьому» (агрегати, фільтри за неключовими полями, join), але
запис упирається в один вузол. DynamoDB дешевий і передбачуваний для запитів за ключем і масштабує запис
горизонтально, але будь-який запит не за ключем - це `Scan` або заздалегідь спроєктований індекс.

## Як масштабується запис

**DynamoDB.** Дані розподілені на розділи за хешем `sensor_id`. Кожен розділ має межу: «Every partition in a
DynamoDB table is designed to deliver a maximum capacity of 3,000 read units per second and 1,000 write units
per second» ([partition key design](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html)).
Один запис елемента до 1 КБ - 1 одиниця запису, тож один датчик може писати до ~1000 вимірювань/с; наш датчик
на 20 мс - 50/с, тобто 5% межі. Нові датчики - нові ключі розділу, які DynamoDB розносить по нових розділах, тож
1 000 чи 100 000 датчиків по 50/с - це просто більше розділів, без змін у коді й без планування потужності
(on-demand). Межа є лише в «гарячого» ключа: якщо один датчик шле більше ~1000/с, ключ треба розбивати
(наприклад, `sensor_id#bucket`). Максимальний розмір елемента - 400 КБ
([Constraints](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html)), сире
вимірювання - ~300 байт.

**Aurora.** Усі записи йдуть в один writer-інстанс. Масштабування - вертикальне: Serverless v2 додає ACU до
`max_capacity`. Під час прогону на 150 вимірюваннях/с база вже була на максимумі 2 ACU з CPU до 100%
([PROCESSING.md](PROCESSING.md)); 10x датчиків - 10x записів в той самий вузол, і стеля - найбільший ACU, після
якого лишається шардування на рівні застосунку. Репліки читання допомагають лише читанню.

## Чому ключі `sensor_id` і `measured_at`

- **Основний запит - історія одного датчика за період.** Ключ розділу `sensor_id` збирає всі вимірювання
  датчика в одному розділі, а ключ сортування `measured_at` впорядковує їх у часі, тож запит - один `Query` з
  `BETWEEN` без фільтрів і сортування в коді.
- **Рівномірний розподіл запису.** Кожен датчик - окремий ключ розділу, тож навантаження ділиться на стільки
  частин, скільки датчиків. Ключ за часом (`measured_at` як ключ розділу) зібрав би всі записи поточної секунди
  в одному «гарячому» розділі.
- **Природна ідемпотентність.** Пара (`sensor_id`, `measured_at`) однозначно визначає вимірювання, тож
  `attribute_not_exists` відсікає повторну доставку, як `UNIQUE (sensor_id, measured_at)` в Aurora.

## Що обрати для потоку телеметрії

Для самого потоку - DynamoDB: запис масштабується горизонтально за кількістю датчиків, оплата за запит без
простою (немає ACU, що чекають на паузу), TTL безкоштовно прибирає старі дані, а основний запит - історія
датчика - лягає на ключ ідеально і відповідає за мілісекунди. Реляційна база потрібна поруч для того, чого
DynamoDB не вміє дешево: агрегатів, звітів по всіх датчиках, join з довідниками. Тому типова схема - така, як
тут: сирий потік у NoSQL з TTL, а оброблені або агреговані дані - в SQL чи аналітичне сховище. Для навчального
обсягу (3 датчики, 150 повідомлень/с) Aurora справляється, але вже зараз вона - найдорожча і найповільніша
ланка конвеєра.
