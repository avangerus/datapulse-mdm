# forge-001 — FRONTEND-CLEANUP P1: dead ingestion screen + inline style

Coordinate: forge-001 (проверочный цикл режима DataPulse Forge)

## Проблема
`docs/FRONTEND-CLEANUP.md` P1 фиксирует: «19 инлайн-стилей (отступы и
flex-ряды)» и цель «никаких магических пикселей в JSX». Факты (OBSERVE):

1. `frontend/src/features/ingestion/IngestionScreen.tsx` — мёртвый код:
   экспортируется, но нигде не импортируется (grep по репозиторию — только
   сам файл). Маршрут `#/ingestion` был удалён для всех ролей в P3-I1-R2
   (PROJECT_STATUS.md, «Route closure and entity context»), а онбординг
   источников перестроен в P3-I2 (`OnboardingScreen`). Файл содержит 5 из
   инлайн-стилей, которые не имеет смысла рефакторить.
2. `frontend/src/features/golden-record/ChangeRequestForm.tsx:96` — живой
   инлайн-стиль `style={{ alignItems: "flex-end" }}` на строке фильтров формы
   заявки.

## Варианты
- A: удалить мёртвый файл + заменить инлайн-стиль utility-классом
  `.dp-align-end` (новый, в блок Layout utilities `base.css`). Минимально,
  полностью в духе FRONTEND-CLEANUP P1.
- B: не трогать IngestionScreen (он не мешает) и только заменить инлайн-стиль.
  Оставляет мёртвый код и не закрывает P1-инвентарь.
- C: выпилить все 6 инлайн-стилей, включая динамический отступ в
  `ReferencesScreen.tsx:146` (`marginLeft: depth * 18`). Требует нового
  CSS-механизма для динамического отступа — выходит за рамки P1-механики.

## Выбор
Вариант A. Удаление недостижимого кода — рефакторинг, не удаление capability
(маршрут уже снят; пользовательский путь не существует). `ReferencesScreen`
(динамический отступ) и остальные инлайн-стили — follow-up в DEVELOPMENT_GRAPH.

## Acceptance criteria
1. `IngestionScreen.tsx` удалён; grep по репозиторию не находит ссылок.
2. Строка формы заявки сохраняет вычисленный стиль: `align-items: flex-end`
   теперь из `.dp-align-end` (тот же результат, без inline-стиля).
3. `cd frontend && npm run gate` (typecheck + build) — PASS.
4. Поведение UI не изменилось; API/контракты/миграции не тронуты.

## Риски и blast radius
Нулевой для пользователей: код недостижим / стиль идентичен. Затронутые
файлы: 2 удаления-изменения + 1 добавление utility. Frozen-артефакты не
тронуты. Human gates не затрагиваются.

## Требуемое ревью
Norman (изменение frontend/вёрстки) — дифф-ревью; browser-прогон не обязателен
(вычисленный стиль идентичен), но при доступном staging — приветствуется.
