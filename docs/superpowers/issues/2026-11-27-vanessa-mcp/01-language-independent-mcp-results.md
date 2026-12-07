# [MCP] Добавить машиночитаемые ответы, независимые от языка интерфейса

Проверено на Vanessa Automation **1.2.043.47** с английским интерфейсом и MCP-сервером `rmcp` 1.1.0. Тип задачи — расширение API.

## Воспроизведение

1. Запустить менеджер Vanessa с английским интерфейсом и подключить тестовый клиент.
2. Запросить `get_form_analysis` с `format: "elements", compact: false` и отдельно с `format: "gherkin"`.
3. Запросить `get_window_list_testclient`, `get_window_list_os`, `user_actions_recording` с `action: "status"` и `manage_variables` с `action: "get"` при пустом контексте.
4. Повторить чтение в сеансе с русским интерфейсом и сравнить поля ответов.

## Фактическое поведение

У `get_form_analysis` заголовок дерева переводится в `Form elements`, а поля строк дерева остаются русскими. В ответе `user_actions_recording` заголовок и имена полей остаются русскими, а признаки записи и завершённого результата приходят как `Yes` или `No`. В списке переменных заголовки разделов остаются русскими, а признак пустого списка переводится. Оба списка окон переводят строку с количеством окон.

Эти строки используются для определения состояния, извлечения шагов и проверки выбранного окна. При изменении перевода интеграциям приходится обновлять Markdown-парсеры.

### Примеры с английского сеанса .47

Чтение состояния записи через `tools/call` с такими параметрами.

```json
{
  "name": "user_actions_recording",
  "arguments": { "action": "status" }
}
```

Начало текста ответа содержит русские имена полей и английские значения.

```text
# Результат записи действий пользователя

- Запись идёт: No
- Есть завершённый результат: Yes
```

`manage_variables` с `{"action":"get"}` при пустом контексте вернул следующий текст.

```text
# Переменные контекста

## Контекст ($var$)

## Сохраняемый контекст ($$var$$)
There are no variables.
```

Другие примеры из того же сеанса. В таблице приведены только строки, определяющие формат ответа.

| Инструмент | Аргументы | Фрагмент ответа |
|---|---|---|
| `get_form_analysis` | `{"format":"elements","compact":false,"only_visible":false}` | `# Analysis of the current form`, `## Form elements`, в строках дерева — `{Видимость:Да}` |
| `get_window_list_testclient` | `{}` | `2 windows found in the testing client:` |
| `get_window_list_os` | `{}` | `1 windows found for taking screenshots:` |

## Ожидаемое поведение

Добавить опциональный машинный формат со стабильными ключами и типизированными значениями по аналогии с `get_vanessa_automation_state(format: "json")` и `get_test_results(format: "json")`. В первую очередь полезны следующие ответы.

- `get_form_analysis` — дерево элементов, состояние формы и текст Gherkin в отдельных полях. Язык Gherkin определяется настройкой генератора.
- `get_window_list_testclient`, `get_window_list_os` — массивы окон. Внутренние окна клиента и окна ОС должны иметь отдельные списки.
- `get_window_screenshot_os` при переданном `file_name` — отдельное поле пути сохранённого файла.
- `user_actions_recording` — булевы признаки записи и готовности результата, числовой ID захвата и текст шагов.
- `manage_variables`, `get_editor_state` — список переменных с областью видимости и состояние вкладок с булевым признаком изменения соответственно.

Сохранить действующий Markdown-формат по умолчанию. В документации указать типы полей и подтвердить одинаковую схему в русской и английской локалях.

### Пример предлагаемого формата

При вызове `user_actions_recording` с `{"action":"status","format":"json"}` ответ мог бы выглядеть так в обеих локалях. Значение ID приведено для примера.

```json
{
  "schemaVersion": "1.0",
  "ok": true,
  "recording": false,
  "hasCompletedResult": true,
  "captureId": 2
}
```

Для пустого контекста `manage_variables` с `{"action":"get","format":"json"}` мог бы вернуть `{"schemaVersion":"1.0","ok":true,"variables":[]}`. Это примеры предлагаемого контракта.

## Исходники версии .47

- [Форматирование состояния формы](https://github.com/Pr-Mex/vanessa-automation/blob/1.2.043.47/VanessaAutomation/Forms/MCPVA/Ext/Form/Module.bsl#L1635-L1652)
- [Форматирование списка переменных](https://github.com/Pr-Mex/vanessa-automation/blob/1.2.043.47/VanessaAutomation/Forms/MCPVA/Ext/Form/Module.bsl#L3319-L3351)
- [Форматирование результата записи](https://github.com/Pr-Mex/vanessa-automation/blob/1.2.043.47/VanessaAutomation/Forms/MCPVA_%D0%A1%D0%BB%D1%83%D0%B6%D0%B5%D0%B1%D0%BD%D1%8B%D0%B9/Ext/Form/Module.bsl#L7215-L7245)
