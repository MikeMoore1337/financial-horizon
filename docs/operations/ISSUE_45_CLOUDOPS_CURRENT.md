# Issue #45 - первая часть актуализации CloudOps

Статус: подготовка отдельного PR, не production receipt.

Базовый main: 9ff3d9a2c8811b26ed9d61f1ec16fe55ac4dc139. Исторический #101 остаётся открытым: его API load использует v1, backup guard требует offsite, а мониторинг не интегрирован с действующим runtime. Не переносить его без проверки.

## Резервирование auth SQLite

- Независимая от PostgreSQL служба, один ежедневный таймер. Не меняет auth runtime и не останавливает backend.
- Снимок через SQLite Online Backup API (включая подтверждённые WAL-транзакции), не простое копирование файла. Проверка обязательных таблиц, integrity_check, foreign_key_check.
- GPG-получатель и keyring берутся из действующего root-only finance backup.env. Никаких новых секретов или вывода содержимого БД.
- Plaintext только в приватном RuntimeDirectory на tmpfs; tmpfs может попадать в swap, поэтому это не полная защита от физического доступа к VPS. Зашифрованный файл сохраняется только после реальной расшифровки, проверки и сравнения SHA-256. Атомарная публикация без перезаписи; 0600, каталог 0700, не менее трёх последних архивов, остальные удаляются после 30 дней.
- При отказе нет ложного PASS; существующие резервные копии не заменяются. Измеренное время проверки восстановленного SQLite не равно полному RTO сервиса.
- Production установка и тест таймера, уведомлений, recovery, ресурсный baseline, RPO/RTO и rollback требуют отдельной проверяемой операторской процедуры после exact-SHA CI. Не запускать systemd unit до приёмки PR и проверки текущего checkout/pin.

Тесты: python -m pytest -q backend/tests/test_fh45_auth_backup.py (настоящие SQLite/GPG, только синтетические данные). Проверки не доказывают работу production.

Остаточный риск: при полной потере VPS и локального keyring/архивов восстановление не гарантировано. В личном режиме offsite не является обязательным gate согласно #66; публичный rollout не разрешён.

Следующие незавершённые критерии: read-only VPS measurements, health/readiness, интеграционная нагрузка v2, fault matrix, реальная PostgreSQL и SQLite restore-приёмка, мониторинг/оповещения с recovery, эксплуатационная доставка и передача доказательств в #70.

## Health и интеграционные проверки

- Backend предоставляет минимальные /healthz и /readyz: ready проверяет реальную SQLite и существующий пул PostgreSQL, ничего не публикует о хранилищах; Caddy не меняется. Наблюдение с VPS через loopback и существующие public smoke.
- Принятый контракт: чтение v1/state, команды v2/commands и отдельные cookie paths. Старый v1 mutation driver #101 не переносится. Из #101 перенесён агрегатор p50/p95/p99/RPS, используется в ограниченных реальных ASGI/SQLite/PostgreSQL CI сценариях (2 профиля, 2/8 workers, 24/64 GET, конкурентный v2 replay, stale ETag, pool exhaustion/recovery).
- Вывод FH45_LOAD_JSON в CI содержит только агрегаты. Это измерение CI ASGI, не TCP/production latency или доказательство предельной пропускной способности.
- Ни одна из новых PostgreSQL проверок пока не считается выполненной без результата точного CI.

## Production baseline и мониторинг (02.12.2026)

Измерено на реальной VPS владельцем в 10:16 UTC: 2 CPU, CPU 54.12–61.58% (разовые секундные замеры), RAM доступно 58.4%, swap занято 29.8%, root/PG volume 98.08% (742 MiB доступно), PostgreSQL 8.88 MiB, 1 из 30 client connections (включая пробу), 0 lock waiters. Все 4 исходных systemd сервиса/таймера active. 37 зашифрованных PG-архивов, возраст новейшего 7.072h, metadata PASS, cryptographic restore на этом прогоне NOT_RUN. Auth archive metadata MISSING; /healthz и /readyz 404. Никаких финансовых мутаций.

**Production release HOLD: DISK_CRITICAL.** Для подготовки нового backend release требуется не менее 5 GiB свободного места и не менее 20% доступных блоков на соответствующем FS (для данного ~37.7 GiB диска ~7.5 GiB). Не очищать Docker volumes, live DB, копии, ключи или предыдущий rollback release. Сначала измерить использование диска, идентифицировать неактивные release directories/cache, подтвердить сохранение рабочего и предыдущего rollback SHA. Не считать логический размер DB размером всего каталога PG.

CI старого HEAD d4e137cd4130b0a44ce5dc652d1b0b8b1f109219: real PostgreSQL 410 passed, isolated encrypted restore 23 tables PASS, auth 303 passed, JS 1205 passed, React 94 passed; exact run https://github.com/MikeMoore1337/financial-horizon/actions/runs/46846768537 failed только npm audit (browser jobs не завершены). ASGI reads: 2 workers/24 HTTP 200, p50 20.903/p95 30.969/p99 38.32 ms, 81.726 RPS; 8 workers/64 HTTP 200, p50 58.869/p95 155.683/p99 276.16 ms, 97.918 RPS; RSS 199976 KiB. Не production benchmark и не максимальная capacity. Dependency lock fix: npm registry-generated receipt https://github.com/MikeMoore1337/financial-horizon/actions/runs/46910916385 (minimatch 11.0.8, audit 0 vulnerabilities); временный workflow удалён, обязательный CI не менялся.

### Минимальный мониторинг
- fh-cloudops-monitor.timer каждые 5 минут после окончания предыдущей проверки, root-only state 0700/0600. Только агрегаты, фиксированные коды событий и bounded read-only loopback/HTTPS probes, без финансовых команд и без приватных URL/query/body/cookie. PostgreSQL usage включает собственный probe. Local pool config 2+1, 3s timeout; pool exhaustion проверяется отдельным CI тестом.
- Пороги начальные, консервативные: disk critical <2 GiB ИЛИ >=90% used, warning <5 GiB ИЛИ >=80%; inode <=5% critical; CPU >=85% 3 прогона; RAM <15% 3 прогона, <5% critical; swap >=80%; PG client connections >=70/90%; lock wait 3 прогона; backup metadata <=26h плюс systemd Result; auth SMTP 72/80 reservations за rolling 24h; health failures critical; 3+ 5xx или 2+ timeout за 6min critical; 10+ revision conflicts/rate limits warning. Метрики событий — нижняя граница (10 событий каждого вида в минуту на процесс, один overflow, journal window 6 min). Не обещать точные error rates при log rotation/rate limit; реальные внешние таймауты Caddy/Cloudflare вне backend event counters. Перезапуски: NRestarts для caddy/auth, не полный журнал ручных рестартов. Изменения объёма DB измерять по истории агрегатов.
- Alert channel: существующий TLS SMTP relay, отдельный root-only /etc/financial-horizon/cloudops-alert.env с FH45_ALERT_TO (адрес задаёт владелец локально; не публиковать). Не использовать платный сервис. Максимум 3 попытки/24h, cooldown 30 min, повтор активного инцидента >=6h, сообщение recovery после успешного исходного инцидента. Резерв 3 попыток сверх 80 auth reservations; это не подтверждает реальную внешнюю квоту relay. При отказе SMTP остаётся journald, сама недоступность всего VPS не видна локальному таймеру. SMTP_ACCEPTED не доказывает доставку в inbox. Состояние пишется до попытки, при невозможности безопасно сохранить state fail closed. --test-alert использует тот же бюджет и требует подтверждения владельцем inbox.
- Проверки: python -m pytest -q backend/tests/test_fh45_monitor.py. Mock SMTP в тестах проверяет логику state/cooldown/recovery, не доставку. Синтетическая проверка metadata не равна GPG restore. Не публиковать systemd Environment, auth paths, email или сырой journal.
- Production установка требует exact-main CI, актуального rollback, protected checkout, свободного диска и создания auth backup directory 0700. Настроить env владельцем, выполнить encrypted SQLite backup + isolated PostgreSQL restore, проверить timer/service и реальные уведомления. Не менять существующие runtime flags/Caddy/SSH/финансовые записи.

### Матрица отказов и ограничения приёмки

Проверки на настоящих компонентах: изолированный CI PG/SQLite/API и browser E2E из #68/#67, v2 replay/stale ETag/owner scope, транзакционный rollback, exhaustion пула, disconnect собственной CI PG-сессии после uncommitted SQL, SQLite write lock перед v2 command. Последние два сценария требуют подтверждения новым CI; код не останавливает production DB. Для SQLite lock успешное повторение команды после снятия блокировки проверяется по revision и balance. Остальные fault scenarios (полная длительная остановка PG, реальное ENOSPC, отказ реального SMTP relay, interruption production backup, backend restart/rollback с рабочим runtime) не отмечать PASS по одной unit-фикстуре. Отдельно проверять отсутствие утечек и данные после восстановления.

Ревью мониторинга выявило два пограничных случая: пустой результат journalctl --grep (exit 1) не должен быть ошибкой, а перевод системных часов назад не должен обнулять rolling alert budget. Добавлены целевые тесты. SMTP repeated failure >=3/6min critical; при отсутствии SMTP доставка не гарантируется. 
