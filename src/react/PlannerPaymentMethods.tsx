import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { safePaymentUrl, validQrData, MAX_QR_BYTES } from '../../finance.js';
import {
  validateCloudPaymentMethods,
  validateObligationPaymentMethods,
} from '../domain/planner/payment-methods.mjs';
import type { PaymentMethod, PaymentMethodType } from '../types/finance';

export type ArchivedPaymentSource = {
  id: string;
  title: string;
  date: string;
  methods: readonly PaymentMethod[];
};

type Command = {
  schema_version: 2;
  client_mutation_id: string;
  base_revision: number;
  action: string;
  expected_entity_revisions: Record<string, number>;
  payload: Record<string, unknown>;
};

type Props = {
  profileId: string;
  revision: number;
  id: string;
  entityRevision: number;
  data: Record<string, unknown>;
  writable: boolean;
  archivedSources?: readonly ArchivedPaymentSource[];
  accountOnly?: boolean;
  onCommand: (command: Command) => Promise<void>;
};

type Draft = {
  profileId: string;
  revision: number;
  entityRevision: number;
  methods: PaymentMethod[];
};

const labels: Record<PaymentMethodType, string> = {
  payment_url: 'Ссылка на оплату',
  sbp_link: 'Ссылка СБП',
  requisites: 'Реквизиты',
  instructions: 'Инструкция',
  qr_image: 'QR-код',
};

const valueLimits: Record<PaymentMethodType, number> = {
  payment_url: 2048,
  sbp_link: 2048,
  requisites: 800,
  instructions: 1200,
  qr_image: 0,
};

async function imageData(file: File): Promise<string> {
  if (
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
    !file.size ||
    file.size > MAX_QR_BYTES
  )
    throw Error('Выберите PNG, JPEG или WebP до 192 КиБ');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const value = 'data:' + file.type + ';base64,' + btoa(binary);
  if (!validQrData(value)) throw Error('QR-изображение повреждено');
  return value;
}

function methodLink(method: PaymentMethod) {
  const url = safePaymentUrl(method.value);
  return (
    <a href={url.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      Открыть {url.hostname}
    </a>
  );
}

export function PlannerPaymentMethods({
  profileId,
  revision,
  id,
  entityRevision,
  data,
  writable,
  archivedSources = [],
  accountOnly = false,
  onCommand,
}: Props) {
  const confirmed = validateObligationPaymentMethods(data);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const active = useRef(true);
  const latest = useRef({ profileId, revision, entityRevision, writable });
  latest.current = { profileId, revision, entityRevision, writable };
  const group = useId();
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const stale =
    draft !== null &&
    (draft.profileId !== profileId ||
      draft.revision !== revision ||
      draft.entityRevision !== entityRevision);
  const archiveOptions = archivedSources.flatMap((source) =>
    source.methods.map((method) => ({
      key: JSON.stringify([source.id, method.id]),
      label: source.title + ' · ' + source.date + ' · ' + method.label,
      method,
    })),
  );

  function open() {
    setError('');
    setSelected('');
    setDraft({ profileId, revision, entityRevision, methods: confirmed });
  }

  function change(index: number, patch: Partial<PaymentMethod>) {
    setDraft((current) =>
      current
        ? {
            ...current,
            methods: current.methods.map((method, i) =>
              i === index ? { ...method, ...patch } : method,
            ),
          }
        : current,
    );
  }

  function changeType(index: number, type: PaymentMethodType) {
    setDraft((current) =>
      current
        ? {
            ...current,
            methods: current.methods.map((method, i) =>
              i === index
                ? {
                    id: method.id,
                    label: method.label,
                    primary: method.primary,
                    type,
                    ...(type === 'qr_image' ? { imageData: '' } : { value: '' }),
                  }
                : method,
            ),
          }
        : current,
    );
  }

  function selectPrimary(index: number) {
    if (!draft) return;
    const methods = draft.methods.map((item, i) => ({ ...item, primary: i === index }));
    setDraft({ ...draft, methods });
  }

  function remove(index: number) {
    if (!draft) return;
    const methods = draft.methods.filter((_, i) => i !== index);
    const primary = methods.some((method) => method.primary);
    setDraft({
      ...draft,
      methods: primary ? methods : methods.map((method, i) => ({ ...method, primary: i === 0 })),
    });
  }

  function add() {
    if (!draft || draft.methods.length >= 6) return;
    const method: PaymentMethod = {
      id: crypto.randomUUID(),
      type: 'instructions',
      label: '',
      value: '',
      primary: draft.methods.length === 0,
    };
    setDraft({ ...draft, methods: [...draft.methods, method] });
  }

  function addArchived() {
    if (!draft || draft.methods.length >= 6 || !selected) return;
    setError('');
    try {
      const item = archiveOptions.find((option) => option.key === selected);
      if (!item || draft.methods.some((method) => method.id === item.method.id))
        throw Error('Способ оплаты уже добавлен или недоступен');
      const [method] = validateCloudPaymentMethods([{ ...item.method, primary: true }]);
      if (!method) throw Error('Способ оплаты недоступен');
      setDraft({
        ...draft,
        methods: [...draft.methods, { ...method, primary: draft.methods.length === 0 }],
      });
      setSelected('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Способ оплаты остался в архиве');
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || stale || !writable || sending.current) return;
    const captured = draft;
    const form = new FormData(event.currentTarget);
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const methods = await Promise.all(
        captured.methods.map(async (method) => {
          if (method.type !== 'qr_image') return method;
          const file = form.get('qr-' + method.id);
          return file instanceof File && file.size
            ? { ...method, imageData: await imageData(file) }
            : method;
        }),
      );
      const paymentMethods = validateCloudPaymentMethods(methods);
      const now = latest.current;
      if (
        !active.current ||
        !now.writable ||
        now.profileId !== captured.profileId ||
        now.revision !== captured.revision ||
        now.entityRevision !== captured.entityRevision
      )
        throw Error('Данные изменились. Откройте редактор повторно.');
      await onCommand({
        schema_version: 2,
        client_mutation_id: crypto.randomUUID(),
        base_revision: captured.revision,
        action: 'planner.obligation.payment_methods',
        expected_entity_revisions: { [id]: captured.entityRevision },
        payload: { id, payment_methods: paymentMethods },
      });
      if (active.current) setDraft(null);
    } catch (failure) {
      if (active.current)
        setError(failure instanceof Error ? failure.message : 'Способы оплаты не сохранены');
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }

  const disabled = !writable || busy || stale;
  return (
    <section aria-label="Способы оплаты">
      <h4>Способы оплаты</h4>
      {!confirmed.length && <p className="small-hint">Нет подтверждённых способов оплаты.</p>}
      {confirmed.map((method) => (
        <div key={method.id}>
          <p>
            <strong>{method.label}</strong> · {labels[method.type]}
            {method.primary && ' · Основной'}
          </p>
          {method.type === 'qr_image' ? (
            <details>
              <summary>Показать QR</summary>
              <img src={method.imageData} alt={method.label} width={160} />
            </details>
          ) : method.type === 'payment_url' || method.type === 'sbp_link' ? (
            methodLink(method)
          ) : (
            <p>{method.value}</p>
          )}
        </div>
      ))}
      {!draft ? (
        <button type="button" className="button-secondary" disabled={!writable} onClick={open}>
          Изменить способы оплаты
        </button>
      ) : (
        <form aria-label="Редактор способов оплаты" onSubmit={(event) => void save(event)}>
          <p className="small-hint">До шести способов. QR-изображение до 192 КиБ.</p>
          <p className="small-hint">Общий лимит QR соответствует лимиту локального бюджета.</p>
          <p className="small-hint">Сохранение способа не означает подтверждение оплаты.</p>
          <fieldset disabled={disabled}>
            {draft.methods.map((method, index) => (
              <div key={method.id} className="surface">
                <label className="field">
                  Тип способа оплаты
                  <select
                    value={method.type}
                    onChange={(event) => changeType(index, event.target.value as PaymentMethodType)}
                  >
                    {Object.entries(labels).map(([type, label]) => (
                      <option key={type} value={type}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Название способа оплаты
                  <input
                    value={method.label}
                    maxLength={80}
                    required
                    onChange={(event) => change(index, { label: event.target.value })}
                  />
                </label>
                {method.type === 'qr_image' ? (
                  <label className="field">
                    QR-изображение
                    <input
                      type="file"
                      name={'qr-' + method.id}
                      accept="image/png,image/jpeg,image/webp"
                      required={!method.imageData}
                    />
                    {method.imageData && 'Сохранённое изображение будет сохранено без замены.'}
                  </label>
                ) : (
                  <label className="field">
                    Сведения для оплаты
                    <textarea
                      value={method.value ?? ''}
                      maxLength={valueLimits[method.type]}
                      required
                      rows={3}
                      onChange={(event) => change(index, { value: event.target.value })}
                    />
                  </label>
                )}
                <label>
                  <input
                    type="radio"
                    name={group}
                    checked={method.primary}
                    onChange={() => selectPrimary(index)}
                  />{' '}
                  Основной
                </label>
                <button type="button" className="button-secondary" onClick={() => remove(index)}>
                  Удалить способ
                </button>
              </div>
            ))}
            <button
              type="button"
              className="button-secondary"
              disabled={draft.methods.length >= 6}
              onClick={add}
            >
              Добавить способ
            </button>
            {archiveOptions.length > 0 && (
              <>
                <label className="field">
                  {accountOnly ? 'Прежний способ оплаты' : 'Способ из локального архива'}
                  <select value={selected} onChange={(event) => setSelected(event.target.value)}>
                    <option value="">Выберите запись и способ</option>
                    {archiveOptions.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="button-secondary"
                  disabled={!selected || draft.methods.length >= 6}
                  onClick={addArchived}
                >
                  {accountOnly ? 'Добавить прежний способ' : 'Добавить из архива в черновик'}
                </button>
              </>
            )}
          </fieldset>
          {stale && <p role="alert">Данные изменились. Откройте редактор повторно.</p>}
          {error && <p role="alert">{error}</p>}
          <div className="setting-actions">
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              onClick={() => setDraft(null)}
            >
              Отмена
            </button>
            <button type="submit" className="button-primary" disabled={disabled}>
              Сохранить способы оплаты
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
