'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { verifyFileEvidence } = require('./write-verification');
const { fileEvidence } = require('./delivery-evidence');
const { operationKey, digest } = require('./operation-journal');

const formats = Object.freeze({
  html: { name: 'HTML 网页', extensions: ['html', 'htm'] },
  svg: { name: 'SVG 图像', extensions: ['svg'] },
  css: { name: 'CSS 样式', extensions: ['css'] },
  js: { name: 'JavaScript', extensions: ['js'] },
  json: { name: 'JSON 数据', extensions: ['json'] },
  pdf: { name: 'PDF 文档', extensions: ['pdf'] },
  md: { name: 'Markdown 文档', extensions: ['md'] },
  txt: { name: '文本文件', extensions: ['txt'] }
});
function createArtifactTool({ choosePath, signal, checkPolicy, renderPdf, recoveryOperations = [], legacyUnknownTools = [], onOperation } = {}) {
  return {
    name: 'save_artifact',
    replayPolicy: 'workspace',
    description: 'Create a standalone user-requested file (HTML, SVG, CSS, JavaScript, JSON, Markdown, text, or PDF). For PDF use a .pdf filename and provide the full document as Markdown, which the app typesets locally. Ask the user to choose its save location, write the complete file, and return the saved path. Use this instead of replying with a code block when the user asks for a file they can open. Do not run or test the created file unless asked.',
    parameters: {
      type: 'object',
      properties: {
        filename: { type: 'string', minLength: 1, maxLength: 180 },
        content: { type: 'string', minLength: 1 }
      },
      required: ['filename', 'content'],
      additionalProperties: false
    },
    async execute({ filename, content } = {}) {
      signal?.throwIfAborted();
      if (typeof filename !== 'string' || filename.length > 180 || filename.startsWith('.') ||
          filename !== path.basename(filename) || /[\\/:\x00-\x1f\x7f]/.test(filename)) {
        throw new Error('文件名只能包含文件名本身，不能包含路径');
      }
      const extension = path.extname(filename).slice(1).toLowerCase();
      const format = formats[extension] || (extension === 'htm' ? formats.html : null);
      if (!Object.hasOwn(formats, extension) && extension !== 'htm') throw new Error('支持 HTML、SVG、CSS、JavaScript、JSON、Markdown、TXT 和 PDF 文件');
      if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content, 'utf8') > 512 * 1024) {
        throw new Error('文件内容不能为空，最大为 512 KiB');
      }
      const key = operationKey('save_artifact', { filename, content });
      if (legacyUnknownTools.includes('save_artifact')) {
        throw Object.assign(new Error('结果未知：旧版运行记录缺少文件保存回执。请先检查原文件，再用新的明确指令继续。'), { code: 'WORKSPACE_OPERATION_UNKNOWN' });
      }
      const previous = recoveryOperations.find(operation => operation.key === key && !operation.recoveryResolved);
      const operationId = previous?.id || randomUUID();
      const render = async () => {
        const result = extension === 'pdf'
          ? await renderPdf({ title: path.parse(filename).name, markdown: content })
          : Buffer.from(content, 'utf8');
        if (!Buffer.isBuffer(result) || !result.length) throw new Error('生成文件为空或格式无效');
        return result;
      };
      const inspectTarget = async target => {
        try {
          const stat = await fs.lstat(target, { bigint: true });
          if (!stat.isFile()) throw new Error('保存目标必须是普通文件');
          return ['dev','ino','size','mtimeNs','ctimeNs'].map(key => String(stat[key])).join(':');
        } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      };
      let target;
      let beforeState;
      let bytes;
      if (previous && previous.state !== 'canceled') {
        target = previous.path;
        if (typeof target !== 'string' || !path.isAbsolute(target) || !format.extensions.includes(path.extname(target).slice(1).toLowerCase())) {
          throw Object.assign(new Error('结果未知：保存目标记录不完整，未重新提交。'), { code: 'WORKSPACE_OPERATION_UNKNOWN' });
        }
        const readback = await verifyFileEvidence(target, { expectedBytes: previous.bytesWritten, expectedHash: previous.afterHash });
        if (readback.existence.status === 'present' && readback.content.status === 'matched') {
          const recovered = { ...previous, state: 'committed', outcome: 'verified', recoveryResolved: true };
          await onOperation?.(recovered);
          Object.assign(previous, recovered);
          return { path: target, bytesWritten: previous.bytesWritten, extension, verification: 'matched', evidence: fileEvidence(readback, extension), recovered: true };
        }
        const current = await inspectTarget(target);
        if (previous.state !== 'prepared' || current !== previous.beforeState) {
          const uncertain = { ...previous, state: 'unknown', outcome: 'unknown' };
          await onOperation?.(uncertain);
          Object.assign(previous, uncertain);
          throw Object.assign(new Error('结果未知：保存目标与上次写入前状态不符。为避免覆盖用户文件，未重新写入。请先检查目标文件。'), { code: 'WORKSPACE_OPERATION_UNKNOWN' });
        }
        bytes = await render();
        if (digest(bytes) !== previous.afterHash) {
          const uncertain = { ...previous, state: 'unknown', outcome: 'unknown' };
          await onOperation?.(uncertain);
          Object.assign(previous, uncertain);
          throw Object.assign(new Error('结果未知：重新生成的文件与原目标摘要不一致，请检查原文件或重新发起保存。'), { code: 'WORKSPACE_OPERATION_UNKNOWN' });
        }
        beforeState = current;
      } else {
        const destination = await choosePath({ filename, format, extension });
        if (!destination) return { canceled: true };
        signal?.throwIfAborted();
        target = path.resolve(destination);
        if (!format.extensions.includes(path.extname(target).slice(1).toLowerCase())) {
          throw new Error('保存扩展名与生成文件类型不一致');
        }
        bytes = await render();
        beforeState = await inspectTarget(target);
        await onOperation?.({ id: operationId, key, name: 'save_artifact', state: 'prepared', path: target, beforeState, afterHash: digest(bytes), bytesWritten: bytes.length });
      }
      signal?.throwIfAborted();
      const temporary = path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomUUID() + '.tmp');
      try {
        await fs.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
        signal?.throwIfAborted();
        if (await inspectTarget(target) !== beforeState) throw Object.assign(new Error('保存目标在确认期间已更改，未覆盖。'), { code: 'WORKSPACE_CHANGED' });
        checkPolicy?.();
        await fs.rename(temporary, target);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
      const readback = await verifyFileEvidence(target, { expectedBytes: bytes.length, expectedHash: digest(bytes) });
      const verification = readback.existence.status === 'present' && readback.content.status === 'matched' ? 'matched' : 'unconfirmed';
      const evidence = fileEvidence(readback, extension);
      const recorded = {
        ...previous,
        id: operationId,
        key,
        name: 'save_artifact',
        state: verification === 'matched' ? 'committed' : 'unknown',
        path: target,
        beforeState,
        afterHash: digest(bytes),
        bytesWritten: bytes.length,
        outcome: verification === 'matched' ? 'verified' : 'unconfirmed',
        ...(previous && verification === 'matched' && { recoveryResolved: true })
      };
      await onOperation?.(recorded);
      if (previous) Object.assign(previous, recorded);
      return { path: target, bytesWritten: bytes.length, extension, verification, evidence };
    }
  };
}

module.exports = { createArtifactTool };
