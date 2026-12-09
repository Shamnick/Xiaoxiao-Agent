'use strict';

// Defaults are scoped to exact, documented model IDs. A gateway's explicit
// parameter schema takes priority, including an explicitly empty list.
// https://developers.openai.com/api/docs/guides/image-generation
// https://docs.byteplus.com/en/docs/ModelArk/image-generation-api
function documented(model) {
  const square = ['1024x1024', '1536x1024', '1024x1536'];
  const qualities = ['low', 'medium', 'high'];
  const counts = [1,2,3,4,5,6,7,8,9,10];
  const openAiCustom = {minPixels:655360, maxPixels:8294400, minAspect:1/3, maxAspect:3, maxEdge:3840, multiple:16};
  const openAiSizes = [...square, '2048x2048', '2048x1152', '2560x1440', '3840x2160', '2160x3840'];
  if (/^gpt-image-2\.5-(?:sunburst|flare)(?:-2026-09-08)?$/.test(model))
    return {sizes:openAiSizes, qualities:[...qualities, 'xhigh', 'max'], source:'OpenAI 官方文档', flexibleSize:true, customSize:openAiCustom, counts};
  if (/^gpt-image-2\.6-(?:sunburst|flare)$/.test(model))
    return {sizes:openAiSizes, qualities:[...qualities, 'xhigh', 'max'], source:'OpenAI 官方文档',
      flexibleSize:true, customSize:openAiCustom, supportsComplexity:true, complexities:['low','medium','high'], counts};
  if (/^gpt-image-2(?:-2026-04-21)?$/.test(model))
    return {sizes:openAiSizes, qualities, source:'OpenAI 官方文档', flexibleSize:true, customSize:openAiCustom, counts};
  if (/^(?:gpt-image-1\.5|gpt-image-1-mini|chatgpt-image-latest)$/.test(model))
    return {sizes:square, qualities, source:'OpenAI 官方文档', counts};
  if (/^gpt-image-1(?:-\d{4}-\d\d-\d\d)?$/.test(model))
    return {sizes:[], qualities:[], source:'', unavailable:'OpenAI API 文档已将此型号标为停用。自定义网关仍可能提供同名路由，请以该连接的响应为准。'};
  const seedream = (sizes, minPixels, maxPixels, minAspect = 1/16, maxAspect = 16) => ({
    sizes, qualities:[], source:'方舟官方文档', flexibleSize:true,
    customSize:{minPixels, maxPixels, minAspect, maxAspect}
  });
  if (/^(?:(?:dola|doubao)-)?seedream-5-5-261028$/.test(model))
    return seedream(['1K','1.5K','2K'], 921600, 8294400);
  if (/^(?:(?:dola|doubao)-)?seedream-5-0-(?:pro-260628|flash-260915)$/.test(model))
    return seedream(['1K','1.5K','2K'], 921600, 4624220);
  if (/^(?:doubao-)?seedream-5-0-(?:lite-)?260128$/.test(model))
    return seedream(['2K','3K','4K'], 3686400, 16777216);
  if (/^(?:doubao-)?seedream-4-5-251128$/.test(model))
    return seedream(['2K','4K'], 3686400, 16777216);
  if (/^(?:doubao-)?seedream-4-0-(?:250828|260415|20260415)$/.test(model))
    return seedream(['1K','2K','4K'], 921600, 16777216);
  return {sizes:[], qualities:[], source:''};
}

function enumValues(raw, valid) {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.filter(v => typeof v === 'string' && valid.test(v)))].slice(0, 100);
}

function normalizedCustomSize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pick = (...names) => names.map(name => raw[name]).find(value => value !== undefined);
  const spec = {
    minPixels:Number(pick('minPixels','min_pixels')),
    maxPixels:Number(pick('maxPixels','max_pixels')),
    minAspect:Number(pick('minAspect','min_aspect')),
    maxAspect:Number(pick('maxAspect','max_aspect'))
  };
  const maxEdge = pick('maxEdge','max_edge'), multiple = pick('multiple','multiple_of');
  if (!Number.isSafeInteger(spec.minPixels) || !Number.isSafeInteger(spec.maxPixels) ||
      !Number.isFinite(spec.minAspect) || !Number.isFinite(spec.maxAspect) ||
      spec.minPixels < 1 || spec.maxPixels < spec.minPixels || spec.minAspect <= 0 || spec.maxAspect < spec.minAspect) return null;
  if (maxEdge !== undefined) {
    if (!Number.isSafeInteger(maxEdge) || maxEdge < 1 || maxEdge > 100000) return null;
    spec.maxEdge = maxEdge;
  }
  if (multiple !== undefined) {
    if (!Number.isSafeInteger(multiple) || multiple < 1 || multiple > 4096) return null;
    spec.multiple = multiple;
  }
  return spec;
}

function imageSpec(model, entry) {
  const doc = documented(model);
  const data = entry?.capabilities?.image_generation ?? entry?.capabilities?.image ?? entry;
  const fields = data?.parameters?.properties ?? data?.parameters ?? data;
  const sizes = enumValues(fields?.size?.enum ?? fields?.supported_sizes ?? fields?.sizes, /^(?:auto|\d{1,2}(?:\.\d)?K|[1-9]\d{1,4}x[1-9]\d{1,4})$/i);
  const qualities = enumValues(fields?.quality?.enum ?? fields?.supported_qualities ?? fields?.qualities, /^[\w.-]{1,30}$/);
  const countValues = fields?.n?.enum ?? fields?.supported_counts ?? fields?.counts;
  const complexityValues = fields?.complexity?.enum ?? fields?.supported_complexities ?? fields?.complexities;
  const counts = Array.isArray(countValues) ? [...new Set(countValues.filter(n => Number.isInteger(n) && n >= 1 && n <= 10))] :
    doc.counts || [1];
  const complexities = Array.isArray(complexityValues)
    ? [...new Set(complexityValues.filter(v => ['low','medium','high'].includes(v)))]
    : doc.complexities || [];
  const catalogCustomSize = normalizedCustomSize(fields?.custom_size_constraints);
  const supportsCustomSize = typeof fields?.supports_custom_size === 'boolean'
    ? fields.supports_custom_size : catalogCustomSize ? true : sizes !== null ? false : Boolean(doc.flexibleSize);
  const customSize = catalogCustomSize ||
    (fields?.supports_custom_size === true ? null : doc.customSize || null);
  const catalogDeclaresSize = sizes !== null || catalogCustomSize !== null || typeof fields?.supports_custom_size === 'boolean';
  const catalogDeclaresComplexity = Array.isArray(complexityValues) || typeof fields?.supports_complexity === 'boolean';
  const catalogDeclaresQuality = qualities !== null;
  const supportsComplexity = typeof fields?.supports_complexity === 'boolean'
    ? fields.supports_complexity : Array.isArray(complexityValues) ? complexities.length > 0 : Boolean(doc.supportsComplexity);
  return {
    counts:countValues ? counts : doc.counts || [1],
    flexibleSize:supportsCustomSize,
    customSize:supportsCustomSize ? customSize : null,
    supportsComplexity,
    complexities,
    unavailable:doc.unavailable,
    sizes:sizes ?? doc.sizes, qualities:qualities ?? doc.qualities,
    source:catalogDeclaresSize || catalogDeclaresQuality || catalogDeclaresComplexity || countValues !== undefined ? '服务商目录声明' : doc.source,
    sizeSource:catalogDeclaresSize ? '服务商目录声明' : doc.source,
    qualitySource:catalogDeclaresQuality ? '服务商目录声明' : doc.source
  };
}
module.exports = { imageSpec };
