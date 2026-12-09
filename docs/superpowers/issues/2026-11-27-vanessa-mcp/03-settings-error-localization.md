# [MCP] Локализовать сообщения и подсказки в ответах настроек Vanessa

Проверенная версия — Vanessa Automation **1.2.043.47**. Оба ответа получены на живом сеансе с английским интерфейсом.

## Воспроизведение

1. Открыть менеджер Vanessa с английским интерфейсом.
2. Вызвать `get_va_settings` со следующими аргументами.

```json
{
  "action": "get",
  "key": "KOTFormatAuditMissingSetting789",
  "format": "json"
}
```

3. Проверить язык полей `errors[0].message` и `errors[0].hint`.

## Фактическое поведение

Фрагмент ответа `get_va_settings` с существенными полями.

```json
{
  "ok": false,
  "errors": [
    {
      "code": "KEY_NOT_FOUND",
      "key": "KOTFormatAuditMissingSetting789",
      "message": "Настройка не найдена.",
      "hint": "Используйте query в action=list."
    }
  ]
}
```

Русское сообщение также возвращается при несовпадении ревизии. Узнать текущую `revision` через `get_va_settings` с `{"action":"list","limit":1,"format":"json"}` и запросить `manage_va_settings` с несовпадающей ревизией. В примере текущая ревизия равна `0`, поэтому передано значение `1`. `dry_run: true` оставляет настройки без изменений.

```json
{
  "action": "apply",
  "parameters_json": "{}",
  "dry_run": true,
  "expected_revision": 1,
  "format": "json"
}
```

Фрагмент фактического ответа.

```json
{
  "ok": false,
  "revision": 0,
  "dry_run": true,
  "errors": [
    {
      "code": "REVISION_MISMATCH",
      "message": "Ревизия настроек изменилась: ожидалась 1, текущая .",
      "hint": "Повторите запрос с актуальной revision."
    }
  ]
}
```

В тексте второй ошибки также пропущено значение `0`, хотя поле `revision` содержит его.

## Ожидаемое поведение

Локализовать пользовательские поля `message` и `hint` на языке менеджера Vanessa. Сохранить стабильные коды ошибок, имена полей, ключи настроек и подстановки значений. Для составных сообщений переводить шаблон до подстановки. Проверить как минимум `KEY_NOT_FOUND` в чтении и `REVISION_MISMATCH` в изменении настроек на русском и английском.

Пример ожидаемого элемента `errors` для английского сеанса.

```json
{
  "code": "REVISION_MISMATCH",
  "message": "Settings revision mismatch: expected 1, current revision is 0.",
  "hint": "Retry with the current revision."
}
```

## Исходники версии .47

- [Ошибки чтения настройки](https://github.com/Pr-Mex/vanessa-automation/blob/1.2.043.47/VanessaAutomation/Forms/MCPVA/Ext/Form/Module.bsl#L19747-L19763)
- [Несовпадение ревизии](https://github.com/Pr-Mex/vanessa-automation/blob/1.2.043.47/VanessaAutomation/Forms/MCPVA/Ext/Form/Module.bsl#L19977-L19984)
