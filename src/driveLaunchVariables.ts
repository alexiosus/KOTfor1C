import type { GlobalVanessaVariable } from './yamlParametersManager';

const accountingKey = 'RecordGLAccountsVariableFromPipeline';
const tradeKey = 'DriveTradeVariable';

export interface DriveLaunchModes { accounting: string; trade: 'Yes' | 'No' }

function readGlobalValue(variables: readonly GlobalVanessaVariable[], key: string): unknown {
    const row = [...variables].reverse().find(item => item.key.toLowerCase() === key.toLowerCase());
    if (!row?.jsonValue) { return row?.value; }
    try { return JSON.parse(row.value); } catch { return undefined; }
}

function readAccountingMode(variables: readonly GlobalVanessaVariable[]): string | undefined {
    const value = readGlobalValue(variables, accountingKey);
    if (typeof value !== 'string' && typeof value !== 'number') { return undefined; }
    const mode = String(value).trim();
    return /^[012]$/u.test(mode) ? mode : undefined;
}

function setGlobalValue(variables: GlobalVanessaVariable[], key: string, value: string | number): void {
    const normalized = key.toLowerCase();
    const matches = (item: GlobalVanessaVariable) => item.key.toLowerCase() === normalized;
    const index = variables.findIndex(matches);
    const row = { key, value: JSON.stringify(value), overrideExisting: true, jsonValue: true };
    if (index < 0) { variables.push(row); return; }
    for (let i = variables.length - 1; i > index; i--) {
        if (matches(variables[i])) { variables.splice(i, 1); }
    }
    variables[index] = row;
}

export function getDriveLaunchModes(variables: readonly GlobalVanessaVariable[]): DriveLaunchModes {
    const trade = readGlobalValue(variables, tradeKey);
    return { accounting: readAccountingMode(variables) ?? '2', trade: typeof trade === 'string' && trade.toLowerCase() === 'yes' ? 'Yes' : 'No' };
}

export function withDriveAccountingVariables(variables: readonly GlobalVanessaVariable[], mode = readAccountingMode(variables)): GlobalVanessaVariable[] {
    const result = [...variables];
    if (mode !== undefined && /^[012]$/u.test(mode)) {
        setGlobalValue(result, accountingKey, Number(mode));
        setGlobalValue(result, 'RecordGLAccountEntriesVariable', mode === '1' ? 'Yes' : 'No');
        setGlobalValue(result, 'UseAccountingTemplatesVariable', mode === '2' ? 'Yes' : 'No');
    }
    return result;
}

export function withDriveLaunchVariables(variables: readonly GlobalVanessaVariable[], modes: Partial<DriveLaunchModes> = {}): GlobalVanessaVariable[] {
    const result = withDriveAccountingVariables(variables, modes.accounting ?? readAccountingMode(variables) ?? '2');
    if (modes.trade !== undefined || !result.some(item => item.key.toLowerCase() === tradeKey.toLowerCase())) {
        setGlobalValue(result, tradeKey, modes.trade ?? 'No');
    }
    return result;
}
