import { useEffect, useState } from "react";
import type { Route } from "../../platform/router";
import { canManageDelivery, mutationContext, readContext } from "../../platform/session";
import { invoke } from "../../platform/http";
import type {
  AcceptedCommand,
  DeliveryAdminSubscription,
  DeliveryChannel,
  DeliveryChannelType,
  DeliveryConsumer,
  DeliveryQuarantineEntry,
  DeliveryStatus,
  ModelDefinition,
  PublishedAttribute,
} from "../../shared/api-types";
import { useApiMutation, useApiQuery } from "../../shared/use-api";
import { hasModelPresentation, isHumanOperableModel, useModelCatalog, type ModelCatalog } from "../../shared/model-presentation";
import { Badge, EmptyState, ErrorBanner, Field, MutationStatus, Panel, QueryView, TechnicalDetails } from "../../shared/ui/primitives";
import { EntityTypeSelect } from "../../shared/ui/selectors";
import { formatDateTime, humanActor } from "../../shared/format";

export type PublicationsScreenProps = Readonly<{ route: Route }>;

type ConsumerForm = Readonly<{ iss: string; sub: string; azp: string; displayName: string }>;
type DeliveryModelEligibility = Readonly<{ eligibleModelIds: readonly string[]; unavailablePublishedCount: number }>;
const EMPTY_CONSUMER_FORM: ConsumerForm = { iss: "", sub: "", azp: "", displayName: "" };

function publishedAttributes(model: ModelDefinition | null): readonly PublishedAttribute[] {
  if (model === null) return [];
  const raw = model.definition["attributes"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is PublishedAttribute => {
    if (item === null || typeof item !== "object") return false;
    const value = item as Record<string, unknown>;
    return typeof value["name"] === "string" && typeof value["type"] === "string";
  });
}

function entityTypeOf(model: { modelId: string; entityType?: string } | undefined): string {
  return model?.entityType ?? model?.modelId ?? "";
}

function deliveryStateLabel(state: DeliveryStatus["state"]): string {
  switch (state) {
    case "NEVER_INSTALLED": return "Не установлено";
    case "FRESH": return "Актуально";
    case "STALE": return "Устарело";
    case "FAILED": return "Ошибка установки";
  }
}

function deliveryStateTone(state: DeliveryStatus["state"]): "ok" | "warn" | "danger" | "info" {
  switch (state) {
    case "FRESH": return "ok";
    case "STALE": return "warn";
    case "FAILED": return "danger";
    case "NEVER_INSTALLED": return "info";
  }
}

export function PublicationsScreen(_props: PublicationsScreenProps) {
  return (
    <div>
      <div className="dp-page-head">
        <div>
          <div className="dp-eyebrow">Распространение</div>
          <h1>Публикации</h1>
          <p>Управление потребителями, подписками и эффективным состоянием доставки опубликованных мастер-данных.</p>
        </div>
      </div>
      {!canManageDelivery() ? (
        <Panel>
          <EmptyState title="Доступ ограничен" message="Для browser-консоли нужна отдельная human identity с ролью управления доставкой. Consumer-сервис работает через проверенный reference consumer." />
        </Panel>
      ) : <DeliveryAdmin />}
    </div>
  );
}

function DeliveryAdmin() {
  const consumersQuery = useApiQuery(
    () => invoke<readonly DeliveryConsumer[]>("listDeliveryConsumers", readContext(), {}),
    [],
  );
  const subscriptionsQuery = useApiQuery(
    () => invoke<readonly DeliveryAdminSubscription[]>("listDeliveryAdminSubscriptions", readContext(), {}),
    [],
  );
  const catalog = useModelCatalog();
  const [consumerForm, setConsumerForm] = useState<ConsumerForm>(EMPTY_CONSUMER_FORM);
  const [selectedConsumerId, setSelectedConsumerId] = useState("");
  const [selectedModelId, setSelectedModelId] = useState("");
  const [targetFreshness, setTargetFreshness] = useState("900");
  const [allowlist, setAllowlist] = useState<readonly string[]>([]);
  const [createdConsumerIdentity, setCreatedConsumerIdentity] = useState<Readonly<{ iss: string; sub: string }> | undefined>(undefined);
  const model = catalog.items.find((item) => item.modelId === selectedModelId);
  const catalogueFingerprint = catalog.items.map((item) => `${item.modelId}:${item.latestVersion}:${item.status}`).join("|");
  const deliveryModelsQuery = useApiQuery<DeliveryModelEligibility>(async () => {
    if (!catalog.ready) return { eligibleModelIds: [], unavailablePublishedCount: 0 };
    const published = catalog.items.filter((item) => item.status === "published");
    const definitions = await Promise.all(published.map(async (item) => ({
      modelId: item.modelId,
      definition: await invoke<ModelDefinition>("getModel", readContext(), { params: { modelId: item.modelId } }),
    })));
    const eligibleModelIds = definitions.filter(({ definition }) => isHumanOperableModel(definition)).map(({ modelId }) => modelId);
    return { eligibleModelIds, unavailablePublishedCount: published.length - eligibleModelIds.length };
  }, [catalog.ready, catalogueFingerprint]);
  const eligibleModelIds = deliveryModelsQuery.state.kind === "ready" ? deliveryModelsQuery.state.data.eligibleModelIds : [];
  const modelQuery = useApiQuery<ModelDefinition | null>(
    () => selectedModelId === "" ? Promise.resolve(null) : invoke<ModelDefinition>("getModel", readContext(), { params: { modelId: selectedModelId } }),
    [selectedModelId],
  );
  const attributes = publishedAttributes(modelQuery.state.kind === "ready" ? modelQuery.state.data : null);
  const attributeKey = attributes.map((attribute) => attribute.name).join("|");

  useEffect(() => {
    if (selectedConsumerId !== "" || consumersQuery.state.kind !== "ready") return;
    const first = consumersQuery.state.data.find((consumer) => consumer.active);
    if (first !== undefined) setSelectedConsumerId(first.consumerId);
  }, [consumersQuery.state, selectedConsumerId]);

  useEffect(() => {
    setAllowlist([]);
  }, [selectedModelId, attributeKey]);

  useEffect(() => {
    if (selectedModelId === "" || deliveryModelsQuery.state.kind !== "ready") return;
    if (!deliveryModelsQuery.state.data.eligibleModelIds.includes(selectedModelId)) setSelectedModelId("");
  }, [selectedModelId, deliveryModelsQuery.state]);

  useEffect(() => {
    if (createdConsumerIdentity === undefined || consumersQuery.state.kind !== "ready") return;
    const created = consumersQuery.state.data.find((consumer) => consumer.iss === createdConsumerIdentity.iss && consumer.sub === createdConsumerIdentity.sub);
    if (created !== undefined) setSelectedConsumerId(created.consumerId);
  }, [consumersQuery.state, createdConsumerIdentity]);

  const registerConsumerMutation = useApiMutation(async () => {
    const accepted = await invoke<AcceptedCommand>("registerDeliveryConsumer", mutationContext(), {
      body: {
        iss: consumerForm.iss.trim(),
        sub: consumerForm.sub.trim(),
        ...(consumerForm.azp.trim() === "" ? {} : { azp: consumerForm.azp.trim() }),
        displayName: consumerForm.displayName.trim(),
      },
    });
    setCreatedConsumerIdentity({ iss: consumerForm.iss.trim(), sub: consumerForm.sub.trim() });
    return accepted;
  });
  const registerSubscriptionMutation = useApiMutation(() =>
    invoke<AcceptedCommand>("registerDeliverySubscription", mutationContext(), {
      params: { consumerId: selectedConsumerId },
      body: { entityType: entityTypeOf(model), targetFreshnessSeconds: Number(targetFreshness), fieldAllowlist: allowlist },
    }),
  );
  const rebindMutation = useApiMutation(() =>
    invoke<AcceptedCommand>("rebindDeliveryConsumer", mutationContext(), {
      params: { consumerId: selectedConsumerId },
      body: { iss: consumerForm.iss.trim(), sub: consumerForm.sub.trim(), ...(consumerForm.azp.trim() === "" ? {} : { azp: consumerForm.azp.trim() }) },
    }),
  );
  const validConsumer = consumerForm.iss.trim() !== "" && consumerForm.sub.trim() !== "" && consumerForm.displayName.trim() !== "";
  const selectedModelIsHumanOperable = modelQuery.state.kind === "ready"
    && modelQuery.state.data !== null
    && isHumanOperableModel(modelQuery.state.data);
  const validSubscription = selectedConsumerId !== ""
    && model !== undefined
    && deliveryModelsQuery.state.kind === "ready"
    && eligibleModelIds.includes(selectedModelId)
    && selectedModelIsHumanOperable
    && Number.isInteger(Number(targetFreshness))
    && Number(targetFreshness) >= 1;

  async function registerConsumer() {
    if (!validConsumer) return;
    const ok = await registerConsumerMutation.execute();
    if (ok) {
      setConsumerForm(EMPTY_CONSUMER_FORM);
      consumersQuery.reload();
    }
  }

  async function registerSubscription() {
    if (!validSubscription) return;
    const ok = await registerSubscriptionMutation.execute();
    if (ok) subscriptionsQuery.reload();
  }

  async function rebindConsumer() {
    if (selectedConsumerId === "" || consumerForm.iss.trim() === "" || consumerForm.sub.trim() === "") return;
    const ok = await rebindMutation.execute();
    if (ok) consumersQuery.reload();
  }

  function toggleField(path: string) {
    setAllowlist((current) => current.includes(path) ? current.filter((item) => item !== path) : [...current, path]);
  }

  return (
    <>
      <Panel title="Зарегистрированные потребители">
        <QueryView state={consumersQuery.state}>
          {(consumers) => consumers.length === 0 ? (
            <EmptyState title="Потребителей пока нет" message="Зарегистрируйте доверенную OAuth-идентичность downstream-системы перед созданием подписки." />
          ) : (
            <div className="dp-table-scroll">
              <table className="dp-table"><thead><tr><th>Название</th><th>Состояние</th></tr></thead><tbody>
                {consumers.map((consumer) => <tr key={consumer.consumerId} className={consumer.consumerId === selectedConsumerId ? "clickable active" : "clickable"} onClick={() => { setSelectedConsumerId(consumer.consumerId); setConsumerForm((current) => ({ ...current, iss: consumer.iss, sub: consumer.sub, displayName: consumer.displayName })); }}><td><b>{consumer.displayName}</b></td><td><Badge tone={consumer.active ? "ok" : "danger"}>{consumer.active ? "Активен" : "Отключён"}</Badge></td></tr>)}
              </tbody></table>
            </div>
          )}
        </QueryView>
        <TechnicalDetails entries={consumersQuery.state.kind === "ready" ? consumersQuery.state.data.flatMap((consumer) => [{ label: `${consumer.displayName}: consumer`, value: consumer.consumerId }, { label: `${consumer.displayName}: issuer`, value: consumer.iss }, { label: `${consumer.displayName}: subject`, value: consumer.sub }]) : []} title="Технические сведения (идентичности потребителей)" />
      </Panel>

      <Panel title="Зарегистрировать потребителя">
        <p className="dp-caption">Укажите issuer и subject ровно так, как они приходят в проверенном JWT потребителя. Это техническая OAuth-идентичность downstream-системы, не секрет и не логин человека; значения берутся из регистрации приложения в IdP и определяют право читать его подписки.</p>
        <div className="dp-filters">
          <Field label="Название *"><input value={consumerForm.displayName} onChange={(event) => setConsumerForm((current) => ({ ...current, displayName: event.target.value }))} placeholder="Витрина закупок" /></Field>
          <Field label="Issuer *"><input value={consumerForm.iss} onChange={(event) => setConsumerForm((current) => ({ ...current, iss: event.target.value }))} placeholder="https://idp.example/realms/prod" /></Field>
          <Field label="Subject *"><input value={consumerForm.sub} onChange={(event) => setConsumerForm((current) => ({ ...current, sub: event.target.value }))} placeholder="service-account-..." /></Field>
          <Field label="Authorized party"><input value={consumerForm.azp} onChange={(event) => setConsumerForm((current) => ({ ...current, azp: event.target.value }))} placeholder="необязательно" /></Field>
        </div>
        <div className="dp-actions"><button className="dp-button" type="button" disabled={!validConsumer} onClick={() => void registerConsumer()}>Зарегистрировать</button></div>
        <MutationStatus state={registerConsumerMutation.state} doneMessage="Потребитель зарегистрирован" />
      </Panel>

      <Panel title="Создать подписку">
        <p className="dp-caption">Поля снимка выбираются явно. Не выбранные поля никогда не попадут в снимок для потребителя. Выбрать можно только опубликованную модель с человекочитаемым описанием и подписями всех полей.</p>
        <div className="dp-filters">
          <Field label="Потребитель *"><select value={selectedConsumerId} onChange={(event) => setSelectedConsumerId(event.target.value)}><option value="">— выберите —</option>{consumersQuery.state.kind === "ready" ? consumersQuery.state.data.filter((consumer) => consumer.active).map((consumer) => <option key={consumer.consumerId} value={consumer.consumerId}>{consumer.displayName}</option>) : null}</select></Field>
          <Field label="Тип данных *"><EntityTypeSelect value={selectedModelId} onChange={setSelectedModelId} autoSelect={false} disabled={deliveryModelsQuery.state.kind !== "ready"} filter={(item) => item.status === "published" && eligibleModelIds.includes(item.modelId)} /></Field>
          <Field label="Допустимая свежесть, секунд *"><input type="number" min={1} value={targetFreshness} onChange={(event) => setTargetFreshness(event.target.value)} /></Field>
        </div>
        {deliveryModelsQuery.state.kind === "loading" ? <p className="dp-field-hint">Проверяем опубликованные модели и подписи их полей…</p> : null}
        {deliveryModelsQuery.state.kind === "error" ? <ErrorBanner message="Не удалось проверить пригодность опубликованных моделей для доставки. Выбор модели заблокирован до успешной проверки." /> : null}
        {deliveryModelsQuery.state.kind === "ready" && deliveryModelsQuery.state.data.unavailablePublishedCount > 0 ? <p className="dp-field-hint">{deliveryModelsQuery.state.data.unavailablePublishedCount} опублик. {deliveryModelsQuery.state.data.unavailablePublishedCount === 1 ? "модель пока недоступна" : "моделей пока недоступны"} для подписки: добавьте в следующую публикацию подписи области, типа и всех полей. После публикации модель появится здесь автоматически.</p> : null}
        {deliveryModelsQuery.state.kind === "ready" && eligibleModelIds.length === 0 ? <p className="dp-field-hint">Нет моделей, которыми можно управлять из этой формы. Опубликуйте модель с человекочитаемым описанием и подписями полей.</p> : null}
        {selectedModelId === "" ? <p className="dp-field-hint">Выберите опубликованный тип, чтобы увидеть его поля.</p> : null}
        {modelQuery.state.kind === "loading" ? <p className="dp-field-hint">Загрузка опубликованной модели…</p> : null}
        {modelQuery.state.kind === "error" ? <ErrorBanner message="Не удалось загрузить описание выбранной модели. Создание подписки заблокировано до успешной проверки." /> : null}
        {selectedModelIsHumanOperable && attributes.length > 0 ? <fieldset className="dp-checklist"><legend>Поля снимка</legend>{attributes.map((attribute) => { const path = `/${attribute.name}`; return <label key={path}><input type="checkbox" checked={allowlist.includes(path)} onChange={() => toggleField(path)} /> {attribute.label}</label>; })}{allowlist.length === 0 ? <p className="dp-field-hint">Сейчас поля не выбраны: в снимке останется только служебная оболочка без атрибутов.</p> : null}</fieldset> : null}
        <div className="dp-actions"><button className="dp-button" type="button" disabled={!validSubscription || modelQuery.state.kind !== "ready"} onClick={() => void registerSubscription()}>Создать подписку</button></div>
        <MutationStatus state={registerSubscriptionMutation.state} doneMessage="Подписка зарегистрирована" />
      </Panel>

      <Panel title="Инвентарь подписок">
        <QueryView state={subscriptionsQuery.state}>{(subscriptions) => subscriptions.length === 0 ? <EmptyState title="Подписок пока нет" message="После регистрации подписка появится здесь и сохранится после новой сессии администратора." /> : <div>{subscriptions.map((subscription) => <AdminSubscription key={subscription.subscriptionId} subscription={subscription} catalog={catalog} onChanged={subscriptionsQuery.reload} />)}</div>}</QueryView>
      </Panel>

      <Panel title="Перепривязать выбранного потребителя">
        <p className="dp-caption">Операция меняет проверенную пару issuer + subject и сохраняется в аудите. Название не меняется.</p>
        <div className="dp-filters"><Field label="Issuer *"><input value={consumerForm.iss} onChange={(event) => setConsumerForm((current) => ({ ...current, iss: event.target.value }))} /></Field><Field label="Subject *"><input value={consumerForm.sub} onChange={(event) => setConsumerForm((current) => ({ ...current, sub: event.target.value }))} /></Field><Field label="Authorized party"><input value={consumerForm.azp} onChange={(event) => setConsumerForm((current) => ({ ...current, azp: event.target.value }))} /></Field></div>
        <div className="dp-actions"><button className="dp-button secondary" type="button" disabled={selectedConsumerId === "" || consumerForm.iss.trim() === "" || consumerForm.sub.trim() === ""} onClick={() => void rebindConsumer()}>Перепривязать</button></div>
        <MutationStatus state={rebindMutation.state} doneMessage="Идентичность перепривязана" />
      </Panel>
      <DeliveryQuarantine />
    </>
  );
}

function AdminSubscription(props: Readonly<{ subscription: DeliveryAdminSubscription; catalog: ModelCatalog; onChanged: () => void }>) {
  const { subscription } = props;
  const [refresh, setRefresh] = useState(0);
  const [allowlist, setAllowlist] = useState<readonly string[]>(subscription.fieldAllowlist ?? []);
  const projectionIsValid = subscription.projectionState === "VALID";
  const projectionIsMissing = subscription.projectionState === "MISSING";
  const statusQuery = useApiQuery(() => invoke<DeliveryStatus>("getDeliverySubscriptionStatus", readContext(), { params: { subscriptionId: subscription.subscriptionId } }), [subscription.subscriptionId, refresh]);
  const model = props.catalog.items.find((item) => item.modelId === subscription.entityType || item.entityType === subscription.entityType);
  const modelQuery = useApiQuery<ModelDefinition | null>(() => model === undefined ? Promise.resolve(null) : invoke<ModelDefinition>("getModel", readContext(), { params: { modelId: model.modelId } }), [model?.modelId]);
  const attributes = publishedAttributes(modelQuery.state.kind === "ready" ? modelQuery.state.data : null);
  const humanOperable = modelQuery.state.kind === "ready" && modelQuery.state.data !== null && isHumanOperableModel(modelQuery.state.data);
  const requiresModelDescription = !hasModelPresentation(model) || (modelQuery.state.kind === "ready" && !humanOperable);
  const projectionMutation = useApiMutation(() => invoke<AcceptedCommand>("setDeliveryProjection", mutationContext(), { params: { subscriptionId: subscription.subscriptionId }, body: { fieldAllowlist: allowlist } }));
  useEffect(() => { setAllowlist(subscription.fieldAllowlist ?? []); }, [subscription.subscriptionId, subscription.projectionRevision, subscription.contractRevision, subscription.projectionState, subscription.fieldAllowlist?.join("|") ?? ""]);
  function toggleField(path: string) { setAllowlist((current) => current.includes(path) ? current.filter((item) => item !== path) : [...current, path]); }
  async function updateProjection() { if (!humanOperable) return; const ok = await projectionMutation.execute(); if (ok) { props.onChanged(); setRefresh((value) => value + 1); } }
  return <section className="dp-subscription-card">
    <div className="dp-subscription-head"><div><h3>{hasModelPresentation(model) ? props.catalog.typeLabel(subscription.entityType) : "Тип данных без человекочитаемого описания"}</h3><p className="dp-caption">Свежесть: {subscription.targetFreshnessSeconds} с · проекция {subscription.projectionRevision ?? "—"} · контракт {subscription.contractRevision ?? "—"}</p>{requiresModelDescription ? <Badge tone="danger">Требуется описание модели</Badge> : null}</div><Badge tone={!projectionIsValid ? "danger" : subscription.active ? "ok" : "danger"}>{projectionIsMissing ? "Проекция отсутствует" : !projectionIsValid ? "Проекция удержана" : subscription.active ? "Активна" : "Отключена"}</Badge></div>
    <QueryView state={statusQuery.state}>{(status) => <><div className="dp-summary-grid"><div><span className="dp-meta">Доставка</span><Badge tone={deliveryStateTone(status.state)}>{deliveryStateLabel(status.state)}</Badge></div><div><span className="dp-meta">Поколение</span><b>{status.lastInstalledGeneration ?? "—"}</b></div><div><span className="dp-meta">Возраст</span><b>{status.ageSeconds === undefined ? "—" : `${status.ageSeconds} с`}</b></div></div><div className="dp-actions"><button className="dp-button secondary" type="button" onClick={() => setRefresh((value) => value + 1)}>Обновить статус</button>{humanOperable && !projectionIsMissing ? <button className="dp-button" type="button" disabled={projectionMutation.state.kind === "busy"} onClick={() => void updateProjection()}>Выпустить новую проекцию</button> : null}</div>{humanOperable ? <MutationStatus state={projectionMutation.state} doneMessage="Новая проекция принята" /> : null}</>}</QueryView>
    {requiresModelDescription ? <div className="dp-error">Для управления полями опубликуйте описание модели с человекочитаемыми подписями области, типа и всех полей. Текущая доставка и её состояние сохранены.</div> : projectionIsMissing ? <div className="dp-error">Для этой подписки не найдена опубликованная проекция: версии и разрешённые поля неизвестны. Консоль не пытается восстановить повреждённую историю. Передайте случай в службу эксплуатации по процедуре восстановления целостности.</div> : !projectionIsValid ? <div className="dp-error">Последняя опубликованная проекция не прошла проверку модели и временно не используется для доставки. Выберите поля ниже и выпустите новую проекцию; состояние полей станет известно после нового выпуска.</div> : null}
    {modelQuery.state.kind === "loading" && hasModelPresentation(model) ? <p className="dp-field-hint">Проверяем описание модели перед изменением проекции…</p> : null}
    {modelQuery.state.kind === "error" ? <div className="dp-error">Не удалось проверить описание модели. Управление полями заблокировано до успешной проверки.</div> : null}
    {humanOperable && !projectionIsMissing && attributes.length > 0 ? <fieldset className="dp-checklist"><legend>{projectionIsValid ? "Поля эффективной проекции" : "Поля новой проекции"}</legend>{attributes.map((attribute) => { const path = `/${attribute.name}`; return <label key={path}><input type="checkbox" checked={allowlist.includes(path)} onChange={() => toggleField(path)} /> {attribute.label}</label>; })}{allowlist.length === 0 ? <p className="dp-field-hint">{projectionIsValid ? "Поля не выбраны: снимок содержит только служебную оболочку без атрибутов." : "Новая проекция останется без атрибутов, пока вы явно не выберете поля."}</p> : null}</fieldset> : null}
    <TechnicalDetails entries={[{ label: "Подписка", value: subscription.subscriptionId }, { label: "Потребитель", value: subscription.consumerId }, { label: "Модель", value: model?.modelId ?? "" }, { label: "Тип сущности", value: subscription.entityType }, { label: "Домен", value: model?.domain ?? "" }, { label: "Атрибуты модели", value: attributes.map((attribute) => attribute.name).join(", ") }, { label: "Состояние проекции", value: subscription.projectionState }, { label: "Разрешённые поля (технически)", value: subscription.fieldAllowlist === null ? (projectionIsMissing ? "неизвестны: проекция отсутствует" : "недоступны: проекция удержана") : allowlist.join(", ") || "поля не выбраны" }, ...(modelQuery.state.kind === "error" ? [{ label: "Ошибка чтения модели", value: modelQuery.state.message }] : []), ...(statusQuery.state.kind === "ready" && statusQuery.state.data.lastErrorMessage !== undefined ? [{ label: "Последняя ошибка потребителя", value: statusQuery.state.data.lastErrorMessage }] : [])]} />
    <ChannelPanel subscriptionId={subscription.subscriptionId} />
  </section>;
}

function ChannelPanel(props: Readonly<{ subscriptionId: string }>) {
  const query = useApiQuery(() => invoke<DeliveryChannel>("getDeliverySubscriptionChannel", readContext(), { params: { subscriptionId: props.subscriptionId } }), [props.subscriptionId]);
  const channel = query.state.kind === "ready" ? query.state.data : null;
  const [channelType, setChannelType] = useState<"" | DeliveryChannelType>(channel?.channelType ?? "");
  const [format, setFormat] = useState(channel?.format ?? "ndjson");
  const [fields, setFields] = useState<Record<string, string>>(() => {
    const config = channel?.transportConfig ?? {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(config)) {
      if (typeof value === "string") result[key] = value;
    }
    return result;
  });
  useEffect(() => {
    if (query.state.kind !== "ready" || query.state.data === null) return;
    const current = query.state.data;
    setChannelType(current.channelType);
    setFormat(current.format ?? "ndjson");
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(current.transportConfig)) {
      if (typeof value === "string") next[key] = value;
    }
    setFields(next);
  }, [query.state.kind, query.state.kind === "ready" ? query.state.data.channelId : ""]);

  const saveMutation = useApiMutation(() =>
    invoke<AcceptedCommand>("saveDeliverySubscriptionChannel", mutationContext(), {
      params: { subscriptionId: props.subscriptionId },
      body: {
        channelType,
        transportConfig: { ...fields },
        ...(channelType === "jdbc-write" ? {} : { format }),
        reason: "настройка канала доставки",
      },
    }),
  );
  const pushMutation = useApiMutation(() =>
    invoke<AcceptedCommand>("enqueueDeliverySubscriptionPush", mutationContext(), {
      params: { subscriptionId: props.subscriptionId },
      body: { reason: "ручной запуск доставки" },
    }),
  );

  function setField(key: string, value: string) {
    setFields((current) => ({ ...current, [key]: value }));
  }

  const fileFields = channelType === "file-sftp"
    ? [
        { key: "host", label: "Хост *", placeholder: "sftp.example.local" },
        { key: "port", label: "Порт", placeholder: "22" },
        { key: "username", label: "Пользователь *", placeholder: "replica" },
        { key: "secretRef", label: "Ссылка на секрет *", placeholder: "CONSUMER_SFTP" },
        { key: "remotePath", label: "Путь к папке *", placeholder: "/exports/supplier" },
      ]
    : channelType === "file-smb"
      ? [
          { key: "host", label: "Хост *", placeholder: "smb.example.local" },
          { key: "port", label: "Порт", placeholder: "445" },
          { key: "share", label: "Шара *", placeholder: "share" },
          { key: "remotePath", label: "Путь в шаре *", placeholder: "outbound" },
          { key: "username", label: "Пользователь *", placeholder: "consumer" },
          { key: "secretRef", label: "Ссылка на секрет *", placeholder: "CONSUMER_SMB" },
        ]
    : channelType === "file-s3"
      ? [
          { key: "endpoint", label: "Endpoint *", placeholder: "http://source-s3:9000" },
          { key: "region", label: "Регион", placeholder: "us-east-1" },
          { key: "bucket", label: "Бакет *", placeholder: "consumer" },
          { key: "objectKey", label: "Путь к папке *", placeholder: "exports/supplier" },
          { key: "accessKey", label: "Ключ доступа *", placeholder: "consumer" },
          { key: "secretRef", label: "Ссылка на секрет *", placeholder: "CONSUMER_S3" },
        ]
      : channelType === "jdbc-write"
        ? [
            { key: "jdbcUrl", label: "JDBC URL *", placeholder: "jdbc:postgresql://consumer-db:5432/replica" },
            { key: "username", label: "Пользователь *", placeholder: "replica_writer" },
            { key: "secretRef", label: "Ссылка на секрет *", placeholder: "CONSUMER_PG" },
            { key: "targetTable", label: "Таблица *", placeholder: "consumer_supplier" },
          ]
        : [];

  const optionalKeys = new Set(["region", "port"]);
  const valid = channelType !== ""
    && fileFields.every((item) => optionalKeys.has(item.key) || (fields[item.key] ?? "").trim() !== "");

  async function save() {
    if (!valid) return;
    const ok = await saveMutation.execute();
    if (ok) query.reload();
  }
  async function pushNow() {
    const ok = await pushMutation.execute();
    if (ok) setTimeout(() => query.reload(), 1500);
  }

  return (
    <section className="dp-channel-panel">
      <h4>Канал доставки (managed push)</h4>
      <p className="dp-caption">Система сама записывает готовый снимок в реплику потребителя или выгружает файл с манифестом. Секреты передаются только ссылками.</p>
      <div className="dp-filters">
        <Field label="Способ доставки">
          <select value={channelType} onChange={(event) => setChannelType(event.target.value as "" | DeliveryChannelType)}>
            <option value="">— не настроен (REST pull) —</option>
            <option value="jdbc-write">БД-реплика (JDBC write)</option>
            <option value="file-sftp">Файлы на SFTP</option>
            <option value="file-smb">Файлы на SMB-шару</option>
            <option value="file-s3">Файлы в S3</option>
          </select>
        </Field>
        {channelType !== "" && channelType !== "jdbc-write" ? (
          <Field label="Формат файла">
            <select value={format} onChange={(event) => setFormat(event.target.value as "csv" | "ndjson" | "xlsx")}>
              <option value="ndjson">NDJSON</option>
              <option value="csv">CSV</option>
              <option value="xlsx">Excel (XLSX)</option>
            </select>
          </Field>
        ) : null}
        {fileFields.map((item) => (
          <Field key={item.key} label={item.label}>
            <input value={fields[item.key] ?? ""} placeholder={item.placeholder} onChange={(event) => setField(item.key, event.target.value)} />
          </Field>
        ))}
      </div>
      <div className="dp-actions">
        <button className="dp-button" type="button" disabled={!valid || saveMutation.state.kind === "busy"} onClick={() => void save()}>Сохранить канал</button>
        {channelType !== "" ? <button className="dp-button secondary" type="button" disabled={pushMutation.state.kind === "busy"} onClick={() => void pushNow()}>Доставить сейчас</button> : null}
      </div>
      <MutationStatus state={saveMutation.state} doneMessage="Канал сохранён; ближайший снимок будет доставлен автоматически" />
      <MutationStatus state={pushMutation.state} doneMessage="Доставка запущена" />
      {channel === null ? <p className="dp-field-hint">Канал ещё не настроен: потребитель работает в режиме REST pull (снапшоты и ack).</p> : (
        <div className="dp-summary-grid">
          <div><span className="dp-meta">Последняя доставка</span><Badge tone={channel.lastStatus === "succeeded" ? "ok" : channel.lastStatus === "failed" ? "danger" : "info"}>{channel.lastStatus === "succeeded" ? "Успешно" : channel.lastStatus === "failed" ? "Ошибка" : channel.lastStatus ?? "не было"}</Badge></div>
          <div><span className="dp-meta">Поколение</span><b>{channel.lastGeneration ?? "—"}</b></div>
          <div><span className="dp-meta">Когда</span><b>{channel.lastPushedAt === undefined ? "—" : formatDateTime(channel.lastPushedAt)}</b></div>
        </div>
      )}
      {channel?.lastErrorMessage !== undefined ? <div className="dp-error">Последняя ошибка: {channel.lastErrorMessage}</div> : null}
    </section>
  );
}

function DeliveryQuarantine() {
  const query = useApiQuery(() => invoke<readonly DeliveryQuarantineEntry[]>("listDeliveryQuarantine", readContext(), {}), []);
  return <Panel title="Мастер-записи, удержанные из доставки"><QueryView state={query.state}>{(items) => items.length === 0 ? <EmptyState title="Удержанных записей нет" message="Все последние решения о публикации прошли проверку полномочий." /> : <div className="dp-table-scroll"><table className="dp-table"><thead><tr><th>Состояние</th><th>Кем принято решение</th><th>Когда</th></tr></thead><tbody>{items.map((item) => <tr key={item.masterEntityId}><td><Badge tone="danger">Не доставляется</Badge></td><td>{humanActor(item.decidedBy)}</td><td>{formatDateTime(item.decidedAt)}</td></tr>)}</tbody></table></div>}</QueryView><TechnicalDetails entries={query.state.kind === "ready" ? query.state.data.flatMap((item) => [{ label: "Мастер-запись", value: item.masterEntityId }, { label: "Решение о публикации", value: item.publicationDecisionId }]) : []} /></Panel>;
}
