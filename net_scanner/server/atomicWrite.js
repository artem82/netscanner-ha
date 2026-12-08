'use strict';

// Запись файла целиком либо никак.
//
// Обычный writeFileSync пишет прямо в целевой файл. Если процесс упадёт
// на середине записи (питание, закрытое окно консоли, Яндекс.Диск схватил
// файл на полпути), на диске остаётся обрезанный JSON — и при следующем
// запуске список объектов вместе с паролями оказывается пустым.
//
// Поэтому содержимое пишется в соседний временный файл, а потом
// переименовывается на место целевого. Переименование в пределах одной
// папки атомарно: файл либо старый целиком, либо новый целиком.

const fs = require('fs');
const path = require('path');

function writeFileAtomic(file, content) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* временного файла может уже не быть */ }
    throw err;
  }
}

module.exports = { writeFileAtomic };
