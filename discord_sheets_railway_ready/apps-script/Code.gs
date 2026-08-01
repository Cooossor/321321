/**
 * Discord → Google Sheets bridge.
 * This script must be bound to the Google Sheet:
 * Google Sheets → Extensions → Apps Script.
 */

const CONFIG = Object.freeze({
  workSheetName: 'Учёт работы',
  logSheetName: 'Журнал операций',
  headerRow: 2,
  firstPlayerRow: 3,
  playerColumn: 1,
  firstDateColumn: 2,
  defaultEmployeeShare: 0.40,
});

/**
 * ONE-TIME SETUP:
 * 1. Replace PASTE_A_LONG_RANDOM_SECRET_HERE with your secret.
 * 2. Run this function once from the Apps Script editor.
 * 3. Authorize access when Google asks.
 */
function setWebhookSecret() {
  const secret = 'PASTE_A_LONG_RANDOM_SECRET_HERE';
  if (!secret || secret === 'PASTE_A_LONG_RANDOM_SECRET_HERE' || secret.length < 24) {
    throw new Error('Insert a random secret of at least 24 characters into setWebhookSecret().');
  }
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) throw new Error('Open this script from the target Google Sheet: Extensions → Apps Script.');
  const properties = PropertiesService.getScriptProperties();
  properties.setProperty('WEBHOOK_SECRET', secret);
  properties.setProperty('SPREADSHEET_ID', spreadsheet.getId());
  console.log(`Webhook secret and spreadsheet ID saved for: ${spreadsheet.getName()}`);
}

/** Run once before deployment to verify the table layout. */
function checkTableStructure() {
  const spreadsheet = getSpreadsheet_();
  const sheet = spreadsheet.getSheetByName(CONFIG.workSheetName);
  if (!sheet) throw new Error(`Sheet "${CONFIG.workSheetName}" was not found.`);

  const names = sheet
    .getRange(CONFIG.firstPlayerRow, CONFIG.playerColumn, Math.max(1, sheet.getLastRow() - CONFIG.firstPlayerRow + 1), 1)
    .getDisplayValues()
    .flat()
    .filter(Boolean);

  if (names.length === 0) throw new Error('No players found in column A.');
  const headers = sheet
    .getRange(CONFIG.headerRow, CONFIG.firstDateColumn, 1, Math.max(1, sheet.getLastColumn() - CONFIG.firstDateColumn + 1))
    .getDisplayValues()[0];

  console.log(JSON.stringify({
    spreadsheet: spreadsheet.getName(),
    sheet: sheet.getName(),
    playersFound: names.length,
    firstPlayers: names.slice(0, 5),
    headerPreview: headers.slice(0, 5),
  }, null, 2));
}

function doGet() {
  try {
    const spreadsheet = getSpreadsheet_();
    return jsonOutput_({
      ok: true,
      status: 'online',
      spreadsheetName: spreadsheet.getName(),
      workSheetName: CONFIG.workSheetName,
    });
  } catch (error) {
    return jsonOutput_({ ok: false, error: errorMessage_(error) });
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error('Empty POST body.');
    }

    const request = JSON.parse(e.postData.contents);
    const expectedSecret = PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET');
    if (!expectedSecret) {
      throw new Error('WEBHOOK_SECRET is not configured. Run setWebhookSecret() once.');
    }
    if (!request.secret || !constantTimeEqual_(String(request.secret), String(expectedSecret))) {
      throw new Error('Invalid webhook secret.');
    }

    const response = handleRequest_(request);
    return jsonOutput_(response);
  } catch (error) {
    console.error(error && error.stack ? error.stack : error);
    return jsonOutput_({ ok: false, error: errorMessage_(error) });
  }
}

function handleRequest_(request) {
  const spreadsheet = getSpreadsheet_();
  const sheet = spreadsheet.getSheetByName(CONFIG.workSheetName);
  if (!sheet) throw new Error(`Sheet "${CONFIG.workSheetName}" was not found.`);

  const action = String(request.action || '');
  if (action === 'status') {
    return {
      ok: true,
      spreadsheetName: spreadsheet.getName(),
      workSheetName: sheet.getName(),
    };
  }

  validateDate_(request.date, request.expectedYear, request.expectedMonth);
  const player = String(request.player || '').trim();
  if (!player) throw new Error('Player is not specified.');

  const playerRow = findPlayerRow_(sheet, player);
  const dateColumn = findDateColumn_(spreadsheet, sheet, request.date);
  const employeeShare = normalizeShare_(request.employeeShare);

  if (action === 'total') {
    const dayTotal = toMoney_(sheet.getRange(playerRow, dateColumn).getValue());
    const monthTotal = getMonthTotal_(sheet, playerRow);
    return {
      ok: true,
      player: player,
      dayTotal: dayTotal,
      employeeDayAmount: roundMoney_(dayTotal * employeeShare),
      monthTotal: monthTotal,
      employeeMonthAmount: roundMoney_(monthTotal * employeeShare),
      cell: sheet.getRange(playerRow, dateColumn).getA1Notation(),
    };
  }

  if (action !== 'add') throw new Error(`Unsupported action: ${action}`);

  const amount = Number(request.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000) {
    throw new Error('Amount must be greater than zero and no more than 1,000,000,000.');
  }

  const lock = LockService.getDocumentLock();
  lock.waitLock(30000);
  try {
    const logSheet = ensureLogSheet_(spreadsheet);
    const interactionId = String(request.interactionId || '').trim();
    if (!interactionId) throw new Error('interactionId is missing.');

    const duplicate = findLoggedOperation_(logSheet, interactionId);
    if (duplicate) {
      return {
        ok: true,
        duplicate: true,
        player: duplicate.player,
        addedAmount: duplicate.addedAmount,
        oldTotal: duplicate.oldTotal,
        newTotal: duplicate.newTotal,
        employeeAmount: roundMoney_(duplicate.newTotal * employeeShare),
        monthTotal: getMonthTotal_(sheet, playerRow),
        cell: duplicate.cell,
      };
    }

    const cell = sheet.getRange(playerRow, dateColumn);
    const oldTotal = toMoney_(cell.getValue());
    const newTotal = roundMoney_(oldTotal + amount);
    cell.setValue(newTotal);
    SpreadsheetApp.flush();

    const monthTotal = getMonthTotal_(sheet, playerRow);
    appendLog_(logSheet, request, player, amount, oldTotal, newTotal, employeeShare, cell.getA1Notation());

    return {
      ok: true,
      duplicate: false,
      player: player,
      addedAmount: roundMoney_(amount),
      oldTotal: oldTotal,
      newTotal: newTotal,
      employeeAmount: roundMoney_(newTotal * employeeShare),
      monthTotal: monthTotal,
      cell: cell.getA1Notation(),
    };
  } finally {
    lock.releaseLock();
  }
}


function getSpreadsheet_() {
  const spreadsheetId = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!spreadsheetId) {
    throw new Error('SPREADSHEET_ID is not configured. Run setWebhookSecret() from the bound Google Sheet.');
  }
  return SpreadsheetApp.openById(spreadsheetId);
}

function findPlayerRow_(sheet, player) {
  const lastRow = sheet.getLastRow();
  if (lastRow < CONFIG.firstPlayerRow) throw new Error('The player list is empty.');

  const values = sheet
    .getRange(CONFIG.firstPlayerRow, CONFIG.playerColumn, lastRow - CONFIG.firstPlayerRow + 1, 1)
    .getDisplayValues()
    .flat();

  const target = normalizeText_(player);
  const index = values.findIndex(value => normalizeText_(value) === target);
  if (index === -1) {
    throw new Error(`Player "${player}" was not found in column A.`);
  }
  return CONFIG.firstPlayerRow + index;
}

function findDateColumn_(spreadsheet, sheet, date) {
  const lastColumn = sheet.getLastColumn();
  const width = lastColumn - CONFIG.firstDateColumn + 1;
  if (width < 1) throw new Error('Date columns were not found.');

  const range = sheet.getRange(CONFIG.headerRow, CONFIG.firstDateColumn, 1, width);
  const raw = range.getValues()[0];
  const display = range.getDisplayValues()[0];
  const timezone = spreadsheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone();

  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index];

    if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
      const formatted = Utilities.formatDate(value, timezone, 'yyyy-M-d');
      if (formatted === `${date.year}-${date.month}-${date.day}`) {
        return CONFIG.firstDateColumn + index;
      }
    }

    if (typeof value === 'number' && value >= 1 && value <= 31 && Math.trunc(value) === Number(date.day)) {
      return CONFIG.firstDateColumn + index;
    }

    const text = String(display[index] || value || '').trim();
    const firstNumber = text.match(/^\s*(\d{1,2})(?:\D|$)/);
    if (firstNumber && Number(firstNumber[1]) === Number(date.day)) {
      return CONFIG.firstDateColumn + index;
    }
  }

  throw new Error(`No column for ${date.day}.${date.month}.${date.year} was found in row ${CONFIG.headerRow}.`);
}

function getMonthTotal_(sheet, playerRow) {
  const lastColumn = sheet.getLastColumn();
  const headers = sheet
    .getRange(CONFIG.headerRow, CONFIG.firstDateColumn, 1, lastColumn - CONFIG.firstDateColumn + 1)
    .getDisplayValues()[0];

  const totalIndex = headers.findIndex(value => normalizeText_(value).includes('итого'));
  if (totalIndex !== -1) {
    const value = sheet.getRange(playerRow, CONFIG.firstDateColumn + totalIndex).getValue();
    return toMoney_(value);
  }

  // Fallback: sum only the date columns.
  let sum = 0;
  const values = sheet
    .getRange(playerRow, CONFIG.firstDateColumn, 1, lastColumn - CONFIG.firstDateColumn + 1)
    .getValues()[0];
  headers.forEach((header, index) => {
    if (/^\s*\d{1,2}(?:\D|$)/.test(String(header))) sum += toMoney_(values[index]);
  });
  return roundMoney_(sum);
}

function ensureLogSheet_(spreadsheet) {
  let sheet = spreadsheet.getSheetByName(CONFIG.logSheetName);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.logSheetName);

  if (sheet.getLastRow() === 0) {
    const headers = [[
      'Дата и время', 'Interaction ID', 'Действие', 'Discord User ID', 'Кто внёс',
      'Server ID', 'Channel ID', 'Игрок', 'Добавлено', 'Было', 'Стало',
      'Доля сотрудника', 'Сотруднику от итога дня', 'Комментарий', 'Ячейка'
    ]];
    sheet.getRange(1, 1, 1, headers[0].length).setValues(headers);
    sheet.getRange(1, 1, 1, headers[0].length).setFontWeight('bold').setBackground('#17365D').setFontColor('#FFFFFF');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function findLoggedOperation_(logSheet, interactionId) {
  const lastRow = logSheet.getLastRow();
  if (lastRow < 2) return null;

  const finder = logSheet
    .getRange(2, 2, lastRow - 1, 1)
    .createTextFinder(interactionId)
    .matchEntireCell(true)
    .findNext();
  if (!finder) return null;

  const row = logSheet.getRange(finder.getRow(), 1, 1, 15).getValues()[0];
  return {
    player: String(row[7] || ''),
    addedAmount: toMoney_(row[8]),
    oldTotal: toMoney_(row[9]),
    newTotal: toMoney_(row[10]),
    cell: String(row[14] || ''),
  };
}

function appendLog_(logSheet, request, player, amount, oldTotal, newTotal, employeeShare, cell) {
  logSheet.appendRow([
    new Date(),
    safeCellText_(request.interactionId),
    'add',
    safeCellText_(request.userId),
    safeCellText_(request.userName),
    safeCellText_(request.guildId),
    safeCellText_(request.channelId),
    safeCellText_(player),
    roundMoney_(amount),
    oldTotal,
    newTotal,
    employeeShare,
    roundMoney_(newTotal * employeeShare),
    safeCellText_(request.comment || ''),
    safeCellText_(cell),
  ]);
}

function validateDate_(date, expectedYear, expectedMonth) {
  if (!date || !Number.isInteger(Number(date.year)) || !Number.isInteger(Number(date.month)) || !Number.isInteger(Number(date.day))) {
    throw new Error('Invalid date received from the bot.');
  }
  const year = Number(date.year);
  const month = Number(date.month);
  const day = Number(date.day);
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new Error('Date is outside the valid range.');

  if (expectedYear && year !== Number(expectedYear)) {
    throw new Error(`The table is configured for year ${expectedYear}, but the current year is ${year}.`);
  }
  if (expectedMonth && month !== Number(expectedMonth)) {
    throw new Error(`The table is configured for month ${expectedMonth}, but the current month is ${month}.`);
  }
}

function normalizeShare_(value) {
  const share = Number(value);
  if (!Number.isFinite(share) || share < 0 || share > 1) return CONFIG.defaultEmployeeShare;
  return share;
}

function normalizeText_(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('ru-RU');
}

function safeCellText_(value) {
  const text = String(value == null ? '' : value);
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

function toMoney_(value) {
  if (value === '' || value == null) return 0;
  const number = Number(String(value).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(number) ? roundMoney_(number) : 0;
}

function roundMoney_(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function constantTimeEqual_(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function errorMessage_(error) {
  return error && error.message ? String(error.message) : String(error);
}

function jsonOutput_(object) {
  return ContentService
    .createTextOutput(JSON.stringify(object))
    .setMimeType(ContentService.MimeType.JSON);
}
