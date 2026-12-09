import { normalizeBuildParameterKey, type CompilerBuildParameter } from './compilerBuildParameters';

export type CompilerBuildValueIssue = Readonly<{ parameter: string; code: string; message: string }>;
export type CompilerBuildValueHint = Readonly<{
    valueKind: 'boolean' | 'number' | 'xmlDateTime';
    min?: number;
    max?: number;
    step?: number | 'any';
    allowBlank: boolean;
}>;

const parameterLabels: Readonly<Record<string, readonly [en: string, ru: string]>> = {
    ScenarioFolder: ['Scenario source folder', 'Каталог исходников сценариев'],
    FeatureFolder: ['Build output folder', 'Каталог результатов сборки'],
    VanessaFolder: ['Vanessa folder', 'Каталог Vanessa'],
    ModelDBSettings: ['Reference infobase catalog', 'Каталог эталонных баз СППР'],
    AuthCompile: ['Validate test client credentials', 'Проверять учётные данные тест-клиента'],
    LaunchDBFolder: ['Launch infobase folder', 'Каталог базы запуска'],
    TestClientDBPath: ['Test client infobase folder', 'Каталог базы тест-клиента'],
    InfobasePath: ['Launch infobase connection', 'Подключение к базе запуска'],
    TestClientDB: ['Test client infobase connection', 'Подключение к базе тест-клиента'],
    ProcessFolder: ['Process source folder', 'Каталог исходников процессов'],
    ModelDBid: ['Reference infobase ID', 'Идентификатор эталонной базы'],
    CompileFile: ['Compilation result file', 'Файл compile.txt'],
    CreateJson: ['Generate launch JSON', 'Создавать JSON запуска'],
    CreateJUnit: ['Generate compilation JUnit', 'Создавать JUnit сборки'],
    JUnitPath: ['Compilation JUnit folder', 'Каталог JUnit сборки'],
    JUnitFile: ['Compilation JUnit file', 'Файл JUnit сборки'],
    LogFile: ['Compiler log file', 'Файл журнала сборки'],
    ResultFile: ['Compiler exit code file', 'Файл кода результата сборки'],
    ErrorFolder: ['Compiler error folder', 'Каталог ошибок сборки'],
    ScenarioLogFile: ['Scenario progress log', 'Журнал выполнения сценария'],
    ScenarioOutFile: ['Scenario result file', 'Файл результата сценария'],
    BDDLogFolder: ['Vanessa error log folder', 'Каталог журналов ошибок Vanessa'],
    ScreenshotsFolder: ['Screenshot folder', 'Каталог снимков экрана'],
    Libraries: ['Vanessa libraries', 'Каталоги библиотек Vanessa'],
    VanessaLibraries: ['Vanessa libraries (alternate key)', 'Каталоги библиотек Vanessa (альтернативный ключ)'],
    JUnitFolder: ['Execution JUnit folder', 'Каталог JUnit выполнения'],
    AllurePath: ['Allure artifact path', 'Путь к результатам Allure'],
    AllureFolder: ['Allure artifact folder', 'Каталог результатов Allure'],
    CucumberFolder: ['Cucumber report folder', 'Каталог отчётов Cucumber'],
    SpprReportFolder: ['SPPR report folder', 'Каталог отчётов СППР'],
    CaptureScreen: ['Capture screenshots', 'Делать снимки экрана'],
    ScreenshotCaptureCommand: ['Screenshot command', 'Команда создания снимка экрана'],
    ScreenshotsPath: ['Screenshot output path', 'Путь для снимков экрана'],
    UseScreenshotComponent: ['Use the screenshot component', 'Использовать компоненту снимков экрана'],
    UseExternalComponent: ['Use the external component', 'Использовать внешнюю компоненту'],
    PidInformation: ['Collect process information', 'Собирать сведения о процессах ОС'],
    TestClientType: ['Test client type', 'Тип тест-клиента'],
    TestClientPort: ['Test client port', 'Порт тест-клиента'],
    DebugMode: ['Debug mode', 'Режим отладки'],
    PauseOnWindowsOpening: ['Window opening delay', 'Пауза при открытии окон'],
    AllureReport: ['Generate Allure reports', 'Создавать отчёты Allure'],
    SafeStepsExecution: ['Run steps in safe mode', 'Безопасное выполнение шагов'],
    JUnitReport: ['Generate execution JUnit', 'Создавать JUnit выполнения'],
    CucumberReport: ['Generate Cucumber reports', 'Создавать отчёты Cucumber'],
    SpprReport: ['Generate SPPR reports', 'Создавать отчёты СППР'],
    ExtraParams: ['Extra test client arguments', 'Дополнительные ключи запуска тест-клиента'],
    WaitWindowTime: ['Window wait timeout', 'Время ожидания окна'],
    NumberOfAttempts: ['Number of attempts', 'Количество попыток выполнения'],
    TimeoutForAsyncSteps: ['Async step timeout', 'Время ожидания асинхронных шагов'],
    TimeoutTestClientStart: ['Test client startup timeout', 'Время ожидания запуска тест-клиента'],
    ErrorAddInfo: ['Extra error information', 'Дополнительные сведения об ошибке'],
    AddImportantInfo: ['Reproduction details', 'Условия воспроизведения ошибки'],
    DetectionTime: ['Error detection time', 'Время обнаружения ошибки'],
    RepoPath: ['Repository URL', 'Адрес репозитория'],
    Branch: ['Repository branch', 'Ветка репозитория'],
    PipelineId: ['Pipeline ID', 'Идентификатор запуска CI'],
    ConfigurationName: ['Configuration name', 'Имя конфигурации'],
    ConfigurationVersion: ['Configuration version', 'Версия конфигурации'],
    Responsible: ['Responsible person', 'Ответственный'],
    UltimateResponsible: ['Final responsible person', 'Конечный ответственный'],
    ScenarioSettingsFilter: ['Scenario settings code filter', 'Отбор по кодам настроек сценариев'],
    UIDScenarioSettingsFilter: ['Scenario settings UID filter', 'Отбор по UID настроек сценариев'],
    ScenarioFilterHasPriority: ['Prioritize the scenario filter', 'Приоритет отбора по сценариям'],
    ProcessSettingsFilter: ['Process settings code filter', 'Отбор по кодам настроек процессов'],
    ProcessFilter: ['Process code filter', 'Отбор по кодам процессов'],
    ThreadsCount: ['Compilation partition count', 'Количество частей сборки'],
    ThreadNumber: ['Partition number from zero', 'Номер части сборки с нуля'],
    ThreadTotal: ['Total compilation partitions', 'Общее число частей сборки'],
    ThreadIndex: ['Partition index from one', 'Номер части сборки с единицы'],
    ExternalMode: ['External processing mode', 'Режим внешней обработки'],
    CreateModellingXml: ['Generate SPPR modelling XML', 'Создавать XML ошибок СППР'],
    FilterTags: ['Include tags', 'Включаемые теги'],
    ExceptionTags: ['Exclude tags', 'Исключаемые теги'],
    SeveralScenariosInOneFile: ['Several scenarios per feature', 'Несколько сценариев в одной feature'],
    SplitFeatureFiles: ['Separate folder for each built test', 'Отдельный каталог для каждого собранного теста']
};

export function getCompilerBuildParameterLabel(key: string, language: 'en' | 'ru'): string | undefined {
    return parameterLabels[key]?.[language === 'ru' ? 1 : 0];
}

// Supplied compiler Form.Module: СтрокуВБулево and ЗаполнитьПараметрыОбработки.
// DebugMode is also an xs:boolean attribute, used directly in a Boolean condition.
const booleanDefaults = new Set([
    'authcompile', 'capturescreen', 'usescreenshotcomponent', 'useexternalcomponent',
    'pidinformation', 'allurereport', 'safestepsexecution', 'junitreport', 'cucumberreport', 'spprreport'
]);
const booleanKeys = new Set([
    ...booleanDefaults, 'createjson', 'createjunit', 'debugmode', 'externalmode',
    'createmodellingxml', 'severalscenariosinonefile', 'scenariofilterhaspriority', 'splitfeaturefiles'
]);
const nonnegativeKeys = new Set(['pauseonwindowsopening', 'waitwindowtime', 'timeoutforasyncsteps', 'timeouttestclientstart']);
const partitionKeys = new Set(['threadscount', 'threadtotal', 'threadnumber', 'threadindex']);
const supportedBooleans = new Set(['true', 'false', 'истина', 'ложь']);

export function getCompilerBuildValueHint(key: string): CompilerBuildValueHint | undefined {
    const normalized = normalizeBuildParameterKey(key);
    if (booleanKeys.has(normalized)) { return Object.freeze({ valueKind: 'boolean', allowBlank: booleanDefaults.has(normalized) }); }
    if (normalized === 'testclientport') { return Object.freeze({ valueKind: 'number', min: 1, max: 65535, step: 1, allowBlank: true }); }
    if (nonnegativeKeys.has(normalized)) { return Object.freeze({ valueKind: 'number', min: 0, step: 'any', allowBlank: true }); }
    if (normalized === 'numberofattempts' || normalized === 'threadscount' || normalized === 'threadtotal') {
        return Object.freeze({ valueKind: 'number', min: 1, max: Number.MAX_SAFE_INTEGER, step: 1, allowBlank: true });
    }
    if (normalized === 'threadnumber' || normalized === 'threadindex') { return Object.freeze({ valueKind: 'number', step: 1, allowBlank: true }); }
    if (normalized === 'detectiontime') { return Object.freeze({ valueKind: 'xmlDateTime', allowBlank: true }); }
    return undefined;
}

function decimalNumber(value: string): number {
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value) ? Number(value) : Number.NaN;
}

/** XML Schema dateTime lexical/calendar checks, within the 1C Date year range.
 * https://www.w3.org/TR/xmlschema-2/#dateTime
 * Avoid Date.parse: it accepts incomplete formats and normalizes impossible dates.
 */
function isXmlDateTime(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))?$/u.exec(value);
    if (!match) { return false; }
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
    if (year < 1 || month < 1 || month > 12 || day < 1 || minute > 59 || second > 59 || hour > 24) { return false; }
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (day > days[month - 1]) { return false; }
    if (hour === 24 && (minute !== 0 || second !== 0 || /[1-9]/u.test(match[7] || '') || (year === 9999 && month === 12 && day === 31))) { return false; }
    if (match[8]) {
        const zoneHour = Number(match[9]); const zoneMinute = Number(match[10]);
        if (zoneHour > 14 || zoneMinute > 59 || (zoneHour === 14 && zoneMinute !== 0)) { return false; }
    }
    return true;
}

/** Validates effective known values without coercing inputs or exposing their contents. */
export function collectCompilerBuildValueIssues(parameters: readonly CompilerBuildParameter[]): readonly CompilerBuildValueIssue[] {
    const values = new Map(parameters.map(parameter => [normalizeBuildParameterKey(parameter.key), parameter]));
    const issues: CompilerBuildValueIssue[] = [];
    const issue = (parameter: CompilerBuildParameter, code: string, message: string) => {
        issues.push(Object.freeze({ parameter: parameter.key, code, message }));
    };
    for (const [key, parameter] of values) {
        if (partitionKeys.has(key)) { continue; }
        const hint = getCompilerBuildValueHint(key);
        if (!hint) { continue; }
        const value = String(parameter.value).trim();
        if (!value && hint.allowBlank) { continue; }
        if (hint.valueKind === 'boolean') {
            if (!supportedBooleans.has(value.toLowerCase())) { issue(parameter, 'invalidBoolean', '{0} must be True, False, Истина or Ложь.'); }
        } else if (hint.valueKind === 'xmlDateTime') {
            if (!isXmlDateTime(value)) { issue(parameter, 'invalidXmlDateTime', '{0} must be a complete XML date and time with a valid calendar date, for example 2026-10-15T12:30:00Z.'); }
        } else {
            const number = decimalNumber(value);
            if (key === 'testclientport' && (!Number.isSafeInteger(number) || number < 1 || number > 65535)) {
                issue(parameter, 'invalidPort', '{0} must be an integer from 1 to 65535.');
            } else if (key === 'numberofattempts' && (!Number.isSafeInteger(number) || number < 1)) {
                issue(parameter, 'invalidPositiveInteger', '{0} must be a positive safe integer.');
            } else if (nonnegativeKeys.has(key) && (!Number.isFinite(number) || number < 0)) {
                issue(parameter, 'invalidNonnegativeNumber', '{0} must be a finite nonnegative number.');
            }
        }
    }

    // Exactly the alias precedence and integer/clamp policy of planCompilerBuildJobs.
    const count = values.get('threadtotal')?.value ? values.get('threadtotal') : values.get('threadscount');
    if (count?.value && (!Number.isSafeInteger(Number(count.value)) || Number(count.value) < 1)) {
        issue(count, 'invalidPartitionCount', '{0} must be a positive safe integer.');
    }
    const index = values.get('threadindex')?.value.trim() ? values.get('threadindex') : values.get('threadnumber');
    if (index?.value.trim()) {
        const requested = Number(index.value) + (normalizeBuildParameterKey(index.key) === 'threadnumber' ? 1 : 0);
        if (!Number.isSafeInteger(requested)) { issue(index, 'invalidPartitionIndex', '{0} must be a safe integer; SPPR clamps the partition index to its available range.'); }
    }
    return Object.freeze(issues);
}
