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


## 03.12.2026 - переход к эксплуатационной приёмке

Последняя owner-проверка общего диска: после полного удаления Squid, включая cache, 1.8 GiB свободно / 96% занято. Увеличение диска невозможно. Сначала восстановить существующий docker-gc.timer через Hermes #1065/#1066/#1067, проверить успешную адресную ротацию, затем повторить read-only ресурсную пробу. Не менять защиту образов/архивов, не удалять Docker volumes. Порог допуска FH остаётся 5 GiB И 20% доступных блоков; это консервативная инженерная граница, не подтверждённая максимальная capacity.

Новые тесты: фактическая схема AuthStore/OAuthStore на синтетических данных, действующие/отозванные sessions, email/OAuth identities, сохранённый rolling mail budget; реальная GPG копия и повторное восстановление. ENOSPC при публикации архива инъецирован на os.link (не реальное заполнение VPS); прежний архив неизменён. Восстановление не перезаписывает существующий файл и удаляет незавершённый plaintext. Перед публикацией backend #45 использовать --encrypted-auth-backup; отсутствие нового проверенного зашифрованного архива блокирует switch, plaintext fallback не допускается. Другие исторические release scripts не менялись, старые private plaintext backups не удалены и не считаются зашифрованными. H-01 GC timer/result теперь входят в мониторинг #45; отсутствие успешного запуска — critical.

### Операторская доставка (без dev)

Исполнять только после обязательного PR/main CI и проверенной доставки исправления GC. Не выполнять ручной финансовый POST с действующей авторизацией. Один SHA на все шаги; если main сместился, повторить аттестацию. Секреты не выводить, выводы журналов ограничивать структурированными событиями.

1. До checkout выполнить read-only проверку диска и текущей release/rollback пары; убедиться, что есть >=5 GiB и >=20% доступных блоков, docker-gc.timer active и последняя GC service Result=success. При нехватке — HOLD. Оператор обновляет только чистый /opt/financial-horizon-ops к утверждённому exact main, без reset --hard.
2. Из корня checkout, экспорт PYTHONDONTWRITEBYTECODE=1, выполнить `python3 scripts/fh45_release_ops.py --sha "$sha" --preflight`, затем штатный `python3 scripts/fh_finance_ops_repin.py --sha "$sha" --preflight` и `FH_FINANCE_PERSONAL_OPS_REPIN=YES python3 scripts/fh_finance_ops_repin.py --sha "$sha" --apply`. Никаких миграций PostgreSQL для #45.
3. `python3 scripts/fh45_release_ops.py --sha "$sha" --prepare`: проверяет текущий rollback source, устанавливает только четыре новых exact systemd unit без enable/restart backend, выполняет новый encrypted auth backup с restore и свежий PG backup + isolated restore на уже установленном pinned PG17 image. Не копирует plaintext на постоянный диск. Записывает агрегатные измерения восстановления.
4. `python3 scripts/fh_finance_active_backend_upgrade.py --sha "$sha" --stage`, затем `python3 scripts/fh_finance_active_backend_upgrade.py --sha "$sha" --publish --encrypted-auth-backup`. Автоматический rollback существующего механизма при отказе сохраняет текущие пользовательские данные; при ручном rollback использовать точный deployed SHA и штатный --rollback. Не восстанавливать старую DB поверх live. Новые таймеры пока не включены.
5. В root-only `/etc/financial-horizon/cloudops-alert.env` (0600) владелец локально задаёт единственный FH45_ALERT_TO=адрес; не передавать адрес или SMTP credentials в чат. Проверить, что основной email-auth.env root-private. `python3 scripts/fh45_release_ops.py --sha "$sha" --test-alert` отправляет одну тестовую попытку через существующий TLS SMTP с тем же лимитом. SMTP_ACCEPTED не равен inbox; владелец подтверждает получение. Если бюджет исчерпан, дождаться штатного cooldown, не сбрасывать state.
6. `python3 scripts/fh45_release_ops.py --sha "$sha" --activate`: exact unit readback, rollback source, health/readiness loopback, включает два новых таймера и выполняет первый мониторинг. Если наблюдаются critical — HOLD, работающие backup/monitor таймеры оставляются для диагностики. При необходимости остановить только новые таймеры `python3 scripts/fh45_release_ops.py --sha "$sha" --deactivate`; архивы/ключи и старый PG backup timer не затрагиваются.
7. Подтвердить точные installed SHA, static release receipt, существующие runtime flags и анонимные 401, отсутствие приватных данных в логах, ручную приёмку владельца, естественный backup/monitor timer run. Зафиксировать sanitized `fh45_auth_backup` journal event (snapshot interval/restore_seconds) и `fh45_postgres_restore` receipt. Доказательство реальной доставки recovery alert — отдельное, без провокации реального production-отказа. Только после этого итог #70.

### Ротация ключей и восстановление

Новый ключ GPG не создавать автоматически. В защищённой root-only среде сначала сгенерировать и проверить новый fingerprint и приватную копию ключа; сохранить прежний ключ для всех retained архивов. На отдельной синтетической копии проверить encrypt/decrypt новым ключом. После согласования, при неработающих backup jobs и с защищённой копией backup.env, атомарно заменить только recipient в существующем backup.env (один keyring для обеих БД), затем запустить обе резервные копии и независимые проверки восстановления; при отказе вернуть предыдущий recipient. Не удалять старые ключи до окончания срока всех архивов и успешного восстановления; не выводить passphrase/key contents. Не считать ежедневный интервал 24h гарантией RPO при сбое задания. Фактический age от начала проверенного snapshot и время isolated restore — измеряемые границы; полное время восстановления сервиса и потери транзакций при аварии требуют отдельного доказательства. Прежние копии не перешифровываются автоматически. Полная потеря VPS/keyring остаётся принятой угрозой личного режима.

### Матрица и критерии

Нагрузочный результат exact ранее проверенного a2d88bea: 24/64 read requests, 2/8 workers, все 200; p50 25.282/73.914 ms, p95 36.537/173.527 ms, p99 51.617/659.298 ms, 73.029/71.005 RPS. Это ASGI CI, не предельная production capacity. Повторять на final SHA. Рост БД — повторные агрегаты pg_database_size, не оценивать по одному снимку. Для личной эксплуатации при устойчивом росте загрузки/ошибок сокращать число параллельных операций и расход места, сначала анализировать pool и задержки, не увеличивать max_connections вслепую. Публичный многопользовательский режим NO_GO без отдельной приёмки #70/ресурсов, privacy/security и решения владельца.

Оставшиеся реальные operational gates: post-GC disk, actual SHA production, PG/SQLite restores with measured receipts, live SMTP inbox/recovery, actual timers/smoke/rollback readiness. Прямой доступ к VPS отсутствует. Ни один непроведённый сценарий не считать PASS, включая полную остановку PG, полную потерю сервера и RTO всего приложения. 


### Дополнительный критический проход перед выпуском

GC freshness проверяется по реальному завершению процесса systemd (ExecMainCode=CLD_EXITED, ExecMainStatus=0, Result=success, ненулевые monotonic timestamps, возраст не более 26h и активный timer). Значение Result=success у никогда не запущенного unit не принимается. Активный запуск GC до 20 min отмечается предупреждением, но блокирует release. Отсутствующая/нечитаемая проба — critical. PostgreSQL restore preflight проверяет точный локальный registry digest и совпадение ID с live PG container; не приравнивает manifest digest к image config ID в classic Docker. Никаких новых pull или изменений deploy/postgres.

В CI добавлен реальный TCP connection-refused сценарий: только выделенный CI engine направляется на локально зарезервированный порт без listener, PostgreSQL service не останавливается; три отказа v2 без ACK, readiness 503, повторная связь, сохранение прежнего подтверждённого изменения и один успешный retry с idempotency replay. Не считать его доказательством длительной полной остановки production PG. Все новые проверки требуют exact-HEAD CI.


### Обязательная расширенная матрица реальных отказов в CI

`ops/qa/fh45-ci-faults.sh` выполняется только в выделенном GitHub-hosted finance-postgres job. Перед разрушительными сценариями проверяются exact service-container ID, закреплённый PG image, loopback synthetic DSN и отдельный tmpfs не более 4 MiB. На production этот сценарий не запускается. Матрица дополняет, а не заменяет существующие тесты.

| Сценарий | Метод проверки | Граница доказательства |
|---|---|---|
| Недоступность PG, повторная команда, перезапуск backend | Реальная остановка CI PG не менее 16 секунд, readiness 503, восстановление, два отдельных процесса Uvicorn, повтор с тем же idempotency key | Только выделенный CI; время не является production RTO |
| ENOSPC | Фактически заполненный ограниченный tmpfs, отказ GPG backup и SQLite auth quota write, неизменность ранее подтверждённых данных, retry после освобождения места | Не заполняет production/runner root |
| Прерывание backup | SIGKILL отдельного synthetic backup process после реального GPG encrypt до публикации; прежний архив расшифрован и проверен, aged partial обнаружен | В аварии plaintext может оставаться в приватном tmpfs до очистки; не заявлять устранение физического риска swap |
| SMTP refusal/timeout | Реальный smtplib TCP к локальному зарезервированному порту и молчащему listener; проверка generic 202, квоты и отсутствия приватных данных в логах | Не проверяет внешний TLS relay и inbox |
| Конкурентность, потеря соединения, replay, конфликт, RLS, guest/reconnect | Существующие real PG, auth, browser и two-device suites | Результаты exact SHA CI, не live user writes |
| Rollback source | Существующий fault-injection rollback + проверка сохранённых source manifests на VPS | Фактический deployment/smoke остаются обязательными |

При оставшейся `.partial` после прерванного backup проверить состояние соответствующего systemd service и отсутствие открытого файла; сохранить последний проверенный архив и выполнить свежий backup/restore. Не удалять завершённые архивы или ключи для устранения симптома. Все новые сценарии требуют подтверждения точным CI; реальная VPS-приёмка и RPO/RTO остаются отдельными.
