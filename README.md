# Tasks API

Лабораторна робота 1 з хмарних технологій. Це простий REST API для списку задач на Node.js (Express)
з базою PostgreSQL. Застосунок зібраний у Docker-образ і працює в AWS на ECS Fargate за балансувальником,
інфраструктура описана в Terraform, а деплой нової версії робить GitHub Actions.

## Лабораторні роботи

| Лаба | Де в репозиторії | Тег |
| --- | --- | --- |
| 1 - REST API в хмарі | корінь: `app/`, `infra/`, `.github/` | `lab1` |
| 2 - автомасштабування, моніторинг, кешування | корінь, документи в `docs/`, `loadtest/` | `lab2` |
| 3 - serverless-конвеєр для IoT-датчиків | [`lab3/`](lab3/) | `lab3` |

## Адреса

Стенд лабораторних 1-2 видалено після захисту (`terraform destroy`), адреси нижче вже не працюють.

- API: http://cloude-tech-lab1-alb-397340860.eu-central-1.elb.amazonaws.com
- Swagger UI: http://cloude-tech-lab1-alb-397340860.eu-central-1.elb.amazonaws.com/docs

## Структура проєкту

```
.
  .env.example
  compose.yaml
  .github/workflows/deploy.yml   збірка образу і деплой в ECS (застосунок і обробник черги)
  app/                           код застосунку і Dockerfile
    Dockerfile
    package.json
    src/
      index.js                   HTTP-сервер
      worker.js                  обробник черги SQS (окремий ECS-сервіс, той самий образ)
      routes.js                  /tasks, /tasks/async
      jobRoutes.js               /jobs/:id
      authors.js
      tasks.js                   вставка задачі та інвалідація кешу списку
      idempotency.js             Idempotency-Key у Redis
      jobs.js                    статуси асинхронних операцій у Redis
      queue.js                   відправка в SQS пакетами
      metrics.js                 латентність у CloudWatch через Embedded Metric Format
      redis.js
      cache.js
      auth.js
      db.js
      openapi.json
  infra/
    bootstrap/                   S3-бакет для state і бюджет, створюється один раз
    main/                        мережа, ALB, ECS, автомасштабування, Redis, RDS, ECR, SQS, секрети і моніторинг
  loadtest/                      сценарії k6 (script.js, idempotency.js, queue.js), run.ps1 і результати прогонів
  docs/                          звіти лабораторної роботи 2 і знімки графіків
  lab3/                          лабораторна робота 3: serverless-конвеєр, окремий README
```

## Локальний запуск

```bash
cp .env.example .env
docker compose up -d --build
curl http://localhost:3000/health
docker compose down
```

## Розгортання в AWS

Потрібні Terraform, AWS CLI і GitHub CLI. У terraform.tfvars треба вписати свою пошту для сповіщень.

```bash
cd infra/bootstrap
cp terraform.tfvars.example terraform.tfvars
terraform init
terraform apply

cd ../main
cp terraform.tfvars.example terraform.tfvars
terraform init
terraform apply

gh workflow run deploy.yml
terraform output app_url
```

Після першого apply ECR порожній, тому workflow треба один раз запустити вручну, далі він іде сам при push у main.

## Токен для POST і DELETE

POST /tasks і DELETE /tasks/:id працюють лише з JWT-токеном. Пароль для входу в AWS можна подивитися
в infra/main, локально логін і пароль беруться з .env.

```bash
terraform output -raw auth_password
curl -X POST http://localhost:3000/login -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"<пароль>"}'

TOKEN=<токен з відповіді>
curl -X POST http://localhost:3000/tasks -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"title":"Купити молоко"}'
curl -X DELETE http://localhost:3000/tasks/1 -H "Authorization: Bearer $TOKEN"
```

У Swagger UI токен вводиться через кнопку Authorize.

## Лабораторна робота 2

Автомасштабування, моніторинг, сповіщення і кешування. Стан після лабораторної роботи 1 позначено тегом `lab1`.

- [docs/AUTOSCALING.md](docs/AUTOSCALING.md) - політика масштабування за CPU (1-4 задачі, ціль 60%), cooldown, знімки
  панелі під час навантаження;
- [docs/LOADTEST.md](docs/LOADTEST.md) - сценарій k6 і результати трьох прогонів;
- [docs/ITERATIONS.md](docs/ITERATIONS.md) - усі ітерації по порядку: калібрування, прогін без кешу, з кешем і
  з виправленнями (keep-alive, кеш даних автора, single-flight), що побачили і яке рішення прийняли;
- [docs/ALERTS.md](docs/ALERTS.md) - alarm «CPU > 70% протягом 2 хв» з листами на email, час реакції;
- [docs/CACHE.md](docs/CACHE.md) - cache-aside для `GET /tasks` і `GET /authors/:username` на Redis, single-flight,
  порівняння трьох прогонів;
- [loadtest/](loadtest/README.md) - сценарій навантаження, запуск однією командою:

```powershell
.\loadtest\run.ps1 -Vus 300 -RunName my-run
```

Нове в застосунку: `GET /tasks` повертає останні 50 задач і заголовок `X-Cache`, `GET /authors/:username` -
кількість задач автора і час останньої (кешується на 5 с, `author_cache_ttl_seconds`), коректне завершення
за SIGTERM, keep-alive 65 с (довше за idle timeout ALB). Кеш вмикається змінною Terraform `cache_enabled`
(за замовчуванням `false`).

## Бонусні завдання лабораторної роботи 2

- [docs/SCHEDULE.md](docs/SCHEDULE.md) - мінімум задач за розкладом (2 з 08:00 до 22:00 за Києвом, 1 вночі),
  чому не 0, економія за місяць і перевірка спрацювання;
- [docs/IDEMPOTENCY.md](docs/IDEMPOTENCY.md) - заголовок `Idempotency-Key` для `POST /tasks`: відповідь зберігається
  в Redis на 24 години, повтор не вставляє другий рядок; тест `loadtest/idempotency.js` і результат прогону;
- [docs/QUEUE.md](docs/QUEUE.md) - `POST /tasks/async`: повідомлення в SQS, відповідь `202` і статус у
  `GET /jobs/:id`, окремий ECS-сервіс-обробник із dead-letter queue і масштабуванням 1-3 задачі від довжини
  черги, доставка «щонайменше один раз», прогін `loadtest/queue.js` зі знімками панелі.
