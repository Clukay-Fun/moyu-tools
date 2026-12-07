import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, mkdtemp, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const script = `
(function (inputPath, outputPath) {
  var source = new File(inputPath);
  var existing = [];
  for (var i = 0; i < app.documents.length; i++) existing.push(app.documents[i]);
  var level = app.userInteractionLevel;
  var owned = null;
  try {
    app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
    var doc = app.open(source);
    for (var j = 0; j < existing.length; j++) {
      if (doc == existing[j]) throw new Error("请先保存并关闭 Illustrator 中的源文件，再重新导出");
    }
    owned = doc;
    var options = new PDFSaveOptions();
    options.preserveEditability = true;
    options.generateThumbnails = false;
    options.optimization = true;
    doc.saveAs(new File(outputPath), options);
  } finally {
    try { if (owned) owned.close(SaveOptions.DONOTSAVECHANGES); }
    finally { app.userInteractionLevel = level; }
  }
})(arguments[0], arguments[1]);`

const appleScript = `on run argv
  set js to item 1 of argv
  set paths to {item 2 of argv, item 3 of argv}
  with timeout of 1800 seconds
    tell application id "com.adobe.illustrator" to do javascript js with arguments paths
  end timeout
end run`

export async function exportMacIllustratorPdf(inputPath: string, outputPath: string) {
  const temporary = await mkdtemp(join(dirname(outputPath), '.moyu-pdf-'))
  const staged = join(temporary, 'export.pdf')
  try {
    await execute('/usr/bin/osascript', ['-e', appleScript, script, inputPath, staged]).catch(error => {
      const detail = String(error.stderr || '').trim()
      if (detail.includes('-1743')) throw new Error('请在系统设置的「隐私与安全性 → 自动化」中允许摸鱼工具箱控制 Illustrator，再重新导出')
      throw new Error(detail || 'Illustrator 导出 PDF 失败')
    })
    const file = await open(staged, 'r')
    try {
      const header = Buffer.alloc(5)
      await file.read(header, 0, header.length, 0)
      if (header.toString() !== '%PDF-') throw new Error('Illustrator 未生成有效的 PDF')
    } finally {
      await file.close()
    }
    await copyFile(staged, outputPath, constants.COPYFILE_EXCL)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
