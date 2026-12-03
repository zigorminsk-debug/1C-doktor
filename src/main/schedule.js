'use strict';
/**
 * Еженедельная проверка через Планировщик заданий Windows (задание текущего пользователя,
 * права администратора не нужны) и автозапуск фонового наблюдения при входе в Windows.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TASK = '1C-Doktor weekly check';
const DAYS = { 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday', 0: 'Sunday' };

function run(args) {
  return new Promise((resolve) => {
    execFile('schtasks.exe', args, { windowsHide: true, timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') });
    });
  });
}

function xmlEscape(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c])); }

/** XML задания: еженедельно, «выполнить при первой возможности», если компьютер был выключен */
function taskXml({ exe, day, time }) {
  const [hh, mm] = String(time || '10:00').split(':');
  const start = new Date();
  start.setHours(Number(hh) || 10, Number(mm) || 0, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  const boundary = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}T${pad(start.getHours())}:${pad(start.getMinutes())}:00`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>1C-Doktor: weekly check of 1C:Enterprise performance settings</Description></RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>${boundary}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByWeek><DaysOfWeek><${DAYS[day] || 'Monday'} /></DaysOfWeek><WeeksInterval>1</WeeksInterval></ScheduleByWeek>
    </CalendarTrigger>
  </Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEscape(exe)}</Command><Arguments>--weekly-check</Arguments></Exec></Actions>
</Task>
`;
}

async function enableWeekly({ exe, day, time }) {
  const file = path.join(os.tmpdir(), `1c-doktor-task-${process.pid}.xml`);
  fs.writeFileSync(file, '\ufeff' + taskXml({ exe, day, time }), 'utf16le');
  try {
    const r = await run(['/Create', '/F', '/TN', TASK, '/XML', file]);
    if (!r.ok) throw new Error('Планировщик заданий: ' + (r.err || r.out).trim());
    return { enabled: true, day, time };
  } finally {
    try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
  }
}

async function disableWeekly() {
  const r = await run(['/Delete', '/F', '/TN', TASK]);
  if (!r.ok && !/не удается найти|cannot find|does not exist/i.test(r.err + r.out)) throw new Error('Планировщик заданий: ' + (r.err || r.out).trim());
  return { enabled: false };
}

async function weeklyStatus() {
  const r = await run(['/Query', '/TN', TASK, '/FO', 'CSV', '/NH']);
  return { enabled: r.ok && r.out.includes(TASK) };
}

module.exports = { enableWeekly, disableWeekly, weeklyStatus, taskXml, TASK };
