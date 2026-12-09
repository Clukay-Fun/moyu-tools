import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, mkdtemp, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const script = `
(function (inputPath, outputPath, action) {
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
    var options;
    if (action === 'outline') {
      for (var k = doc.textFrames.length - 1; k >= 0; k--) {
        try { doc.textFrames[k].createOutline(); }
        catch (error) { throw new Error("部分文字无法转曲，请检查锁定或隐藏的文字对象"); }
      }
      if (doc.textFrames.length) throw new Error("文档中仍有未转曲的文字");
      options = new IllustratorSaveOptions();
      options.pdfCompatible = true;
    } else {
      options = new PDFSaveOptions();
      options.preserveEditability = action !== 'minimal-pdf';
      options.generateThumbnails = false;
      options.optimization = true;
      if (action === 'minimal-pdf') {
        options.compressArt = true;
        options.colorDownsamplingMethod = DownsampleMethod.BICUBICDOWNSAMPLE;
        options.colorDownsampling = 250;
        options.colorDownsamplingImageThreshold = 250;
        options.grayscaleDownsamplingMethod = DownsampleMethod.BICUBICDOWNSAMPLE;
        options.grayscaleDownsampling = 250;
        options.grayscaleDownsamplingImageThreshold = 250;
        options.monochromeDownsamplingMethod = DownsampleMethod.BICUBICDOWNSAMPLE;
        options.monochromeDownsampling = 250;
        options.monochromeDownsamplingImageThreshold = 250;
        options.colorCompression = CompressionQuality.JPEGMINIMUM;
        options.grayscaleCompression = CompressionQuality.JPEGMINIMUM;
      }
    }
    doc.saveAs(new File(outputPath), options);
  } finally {
    try { if (owned) owned.close(SaveOptions.DONOTSAVECHANGES); }
    finally { app.userInteractionLevel = level; }
  }
})(arguments[0], arguments[1], arguments[2]);`

// Illustrator 的 do javascript / with arguments 事件代码，冷启动时也可编译。
const appleScript = `on run argv
  set js to item 1 of argv
  set paths to {item 2 of argv, item 3 of argv, item 4 of argv}
  with timeout of 1800 seconds
    tell application id "com.adobe.illustrator" to «event miscDjxM» js given «class JArg»:paths
  end timeout
end run`

export async function exportMacIllustratorFile(inputPath: string, outputPath: string, action: 'standard-pdf' | 'minimal-pdf' | 'outline') {
  const temporary = await mkdtemp(join(dirname(outputPath), '.moyu-export-'))
  const staged = join(temporary, action === 'outline' ? 'export.ai' : 'export.pdf')
  try {
    await execute('/usr/bin/osascript', ['-e', appleScript, script, inputPath, staged, action]).catch(error => {
      const detail = String(error.stderr || '').trim()
      if (detail.includes('-1743')) throw new Error('请在系统设置的「隐私与安全性 → 自动化」中允许摸鱼工具箱控制 Illustrator，再重新导出')
      throw new Error(detail || 'Illustrator 导出失败')
    })
    const file = await open(staged, 'r')
    try {
      const header = Buffer.alloc(5)
      await file.read(header, 0, header.length, 0)
      if (header.toString() !== '%PDF-') throw new Error('Illustrator 未生成有效的输出文件')
    } finally {
      await file.close()
    }
    await copyFile(staged, outputPath, constants.COPYFILE_EXCL)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
