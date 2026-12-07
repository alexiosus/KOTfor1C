# [MCP] TestClient не подключается, если в параметре /C передать обычный текст

Проверено на Windows в Vanessa Automation **1.2.043.52**, MCP **1.97**, платформа 1С **8.3.27.2074**. Проверка выполнена на временной файловой базе с пользователем без пароля. Вызовы отправлялись непосредственно в MCP Vanessa.

## Воспроизведение

1. Запустить менеджер Vanessa с MCP.
2. Добавить профиль тонкого клиента для доступной файловой базы через `manage_test_client_profiles` с `action: add`. В `additional_parameters` указать имя действующего пользователя базы и следующую строку запуска:

   ```text
   /DisableSplash /DisableStartupDialogs /C"Probe with spaces"
   ```

3. Проверить поле через `manage_test_client_profiles` с `action: get`. Вызвать `manage_test_client` с `action: connect` и именем профиля в `profileName`.

## Фактическое поведение

Vanessa сохраняет параметры и передаёт `/C` запущенному `1cv8c.exe`. Затем `manage_test_client` сообщает «не удалось подключить». В ответе со списком профилей TestClient остаётся отключённым. В журнале менеджера:

```text
При подключении TestClient возникло сообщение:
Invalid structure attribute name specified
```

Сообщение записано в `ExternalDataProcessor.VanessaAutomation.Form.УправляемаяФорма.Form`, строка 35503. Ошибка воспроизвелась с именами профилей с пробелом и без пробела. С тем же пользователем и базой, без `/C` или с `/C"ProbeToken=alpha beta;"`, клиент подключался.

## Ожидаемое поведение

Пользовательский текст в параметре `/C` передаётся приложению, а служебные параметры Vanessa разбираются отдельно. Если Vanessa поддерживает только конкретный формат пользовательского значения, ожидается проверка с ясным сообщением до запуска процесса клиента.

В 1С значение `/C` доступно конфигурации как `LaunchParameter`. [Руководство разработчика 1С](https://1c-dn.com/download-trial/files/guides/developer_guide.pdf#page=1910).

Связано с [KOTfor1C #79](https://github.com/alexiosus/KOTfor1C/issues/79).
