'use strict';

const imageSettings = (() => {
  const cache = new Map();
  let currentKey, revision = 0, loading = false;
  const size = $('generationImageSize'), quality = $('generationImageQuality'), note = $('imageSpecNote');
  const count = $('generationImageCount');
  const customRow = $('generationImageCustomSizeRow'), custom = $('generationImageCustomSize');
  const customError = $('generationImageCustomSizeError');
  const complexity = $('generationImageComplexity'), complexityRow = $('generationImageComplexityRow');
  let flexibleSize = false, customSize = null;
  const labels = {low:'低', medium:'中', high:'高', xhigh:'极高', max:'最大', standard:'标准', hd:'高清', '3840x2160':'4K 横版 · 3840 × 2160', '2160x3840':'4K 竖版 · 2160 × 3840'};
  function fill(select, values, selected, allowCustom = false) {
    const options = values.filter(v => v !== 'auto').map(v => new Option(labels[v] || v.replace(/(\d)x(\d)/, '$1 × $2'), v));
    if (allowCustom) options.push(new Option('自定义像素尺寸…', 'custom'));
    select.replaceChildren(new Option('模型默认', ''), ...options);
    select.value = allowCustom && selected === 'custom' ? 'custom' : values.includes(selected) && selected !== 'auto' ? selected : '';
    select.disabled = !options.length;
  }
  async function sync(row, fields, force = false) {
    const key = row && JSON.stringify([row.id, row.model, row.baseUrl]);
    if (key === currentKey && !fields && !force) return;
    const changed = currentKey !== key;
    currentKey = key;
    const ticket = ++revision;
    const selectedSize = fields?.generationImageSize ?? (changed ? '' : size.value);
    const selectedQuality = fields?.generationImageQuality ?? (changed ? '' : quality.value);
    const selectedComplexity = fields?.generationImageComplexity ?? (changed ? '' : complexity.value);
    const selectedCount = fields?.generationImageCount ?? (changed ? '1' : count.value);
    loading = false;
    if (!row) {
      flexibleSize = false; customSize = null;
      fill(size, [], ''); fill(quality, [], '');
      fill(complexity, [], ''); complexityRow.hidden = true;
      customRow.hidden = true; custom.required = false; custom.value = '';
      count.replaceChildren(new Option('1 张', '1')); count.disabled = true;
      note.textContent = '';
      return;
    }
    let hit = cache.get(key);
    if (!hit || hit.expires < Date.now() || force) {
      hit = {expires:Date.now() + 300000, value:api.providers.imageSpec(row.id)
        .catch(() => ({sizes:[], qualities:[], offline:true}))};
      cache.set(key, hit);
    }
    loading = true;
    size.disabled = quality.disabled = complexity.disabled = count.disabled = true;
    complexityRow.hidden = true;
    note.textContent = '读取模型规格…';
    const result = await hit.value;
    if (revision !== ticket) return;
    loading = false;
    flexibleSize = Boolean(result.flexibleSize && !result.offline);
    customSize = result.customSize && typeof result.customSize === 'object' ? result.customSize : null;
    fill(size, result.sizes, selectedSize, flexibleSize);
    if (selectedSize === 'custom' && typeof fields?.generationImageCustomSize === 'string') custom.value = fields.generationImageCustomSize;
    fill(quality, result.qualities, selectedQuality);
    fill(complexity, result.supportsComplexity ? result.complexities || [] : [], selectedComplexity);
    complexityRow.hidden = !result.supportsComplexity || !result.complexities?.length;
    complexity.disabled = complexityRow.hidden || result.complexities.length <= 1;
    const counts = result.counts?.length ? result.counts : [1];
    count.replaceChildren(...counts.map(n => new Option(n + ' 张', String(n))));
    count.value = counts.includes(Number(selectedCount)) ? selectedCount : String(counts[0]);
    count.disabled = counts.length === 1;
    const sources = [...new Set([result.sizeSource, result.qualitySource].filter(Boolean))];
    const notices = [];
    if (result.offline) notices.push('目录暂不可用');
    if (result.unavailable) notices.push(result.unavailable);
    else if (sources.length > 1) notices.push('尺寸：' + result.sizeSource + ' · 质量：' + result.qualitySource);
    else if (sources.length) notices.push('规格来源：' + sources[0]);
    else notices.push('目录未声明尺寸或质量，使用模型默认值');
    if (!result.unavailable && flexibleSize) notices.push(customSize
      ? customSizeHint(customSize) : '支持自定义尺寸；当前连接未声明具体范围');
    if (!result.unavailable && result.source !== '服务商目录声明' && result.source) notices.push('当前网关兼容性待实测');
    const latest = result.evidence?.at(-1);
    if (latest) {
      const time = new Date(latest.at).toLocaleString('zh-CN', {hour12:false});
      const requested = Object.entries(latest.requested || {}).map(([key, value]) => key + ' ' + value).join(' · ');
      const observed = latest.output?.width && latest.output?.height ? '实收 ' + latest.output.width + ' × ' + latest.output.height
        : latest.output?.mimeType ? '收到 ' + latest.output.mimeType : '';
      const state = latest.outcome === 'observed' ? ['本连接实测', requested, observed].filter(Boolean).join(' · ')
        : latest.outcome === 'http_rejected' ? '本连接收到 HTTP ' + latest.httpStatus + ' 拒绝；服务未说明具体拒绝原因'
        : latest.outcome === 'accepted' ? '服务已接受请求，尚无可核实输出'
        : latest.outcome === 'transport_unknown' ? '提交后未收到响应，结果未知'
        : '已记录提交，等待服务响应';
      notices.push(state + ' · ' + time);
    } else notices.push('当前连接尚无生成实测');
    note.textContent = notices.join(' · ');
    customRow.hidden = !(flexibleSize && size.value === 'custom');
    custom.required = !customRow.hidden;
    validateCustom();
    updateGenerationComposer();
  }
  function validateCustom() {
    if (customRow.hidden) {
      custom.setCustomValidity(''); custom.removeAttribute('aria-invalid');
      customError.hidden = true; customError.textContent = '';
      return true;
    }
    let message = '';
    if (!custom.value.trim()) message = '请输入自定义尺寸。';
    else {
      const match = /^(\d{1,5})x(\d{1,5})$/i.exec(custom.value.trim());
      const width = Number(match?.[1]), height = Number(match?.[2]);
      const pixels = width * height, ratio = width / height;
      const valid = Boolean(match && Number.isSafeInteger(pixels) && width > 0 && height > 0 &&
        (customSize ? pixels >= customSize.minPixels && pixels <= customSize.maxPixels &&
          ratio >= customSize.minAspect && ratio <= customSize.maxAspect &&
          (!customSize.maxEdge || Math.max(width,height) <= customSize.maxEdge) &&
          (!customSize.multiple || width % customSize.multiple === 0 && height % customSize.multiple === 0)
          : true));
      if (!valid) message = customSize ? customSizeError(customSize) :
        '请输入有效的正整数像素尺寸；当前连接未声明尺寸范围，模型服务会校验实际可用范围。';
    }
    custom.setCustomValidity(message);
    customError.hidden = !message;
    customError.textContent = message;
    if (message) custom.setAttribute('aria-invalid','true'); else custom.removeAttribute('aria-invalid');
    return !message;
  }
  function customSizeHint(spec) {
    const bits = [];
    const format = value => Number(value).toLocaleString('zh-CN');
    if (spec.minPixels && spec.maxPixels) bits.push('总像素 ' + format(spec.minPixels) + '–' + format(spec.maxPixels));
    if (spec.minAspect && spec.maxAspect) bits.push('比例 ' + ratioLabel(spec.minAspect) + '–' + ratioLabel(spec.maxAspect));
    if (spec.maxEdge) bits.push('单边≤' + format(spec.maxEdge));
    if (spec.multiple) bits.push(spec.multiple + ' 的倍数');
    return '自定义 ' + bits.join(' · ');
  }
  function ratioLabel(value) {
    if (value >= 1) return Number.isInteger(value) ? value + ':1' : String(value) + ':1';
    const inverse = 1 / value;
    return Number.isInteger(inverse) ? '1:' + inverse : '1:' + inverse.toFixed(2);
  }
  function customSizeError(spec) { return '尺寸不符合当前模型范围。' + customSizeHint(spec) + '。'; }
  size.onchange = () => {
    customRow.hidden = !(flexibleSize && size.value === 'custom');
    custom.required = !customRow.hidden;
    validateCustom();
    updateGenerationComposer();
    if (!customRow.hidden) custom.focus();
  };
  custom.oninput = () => { validateCustom(); updateGenerationComposer(); };
  return {sync, pending:() => loading, validCustom:validateCustom};
})();
