'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>');
global.DOMParser = dom.window.DOMParser;
global.Node = dom.window.Node;

// Load main.js without invoking the obsidian Plugin base class.
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'obsidian') {
    class DummyPlugin {}
    return {
      Plugin: DummyPlugin, MarkdownView: class {}, Notice: class {}, PluginSettingTab: class {}, Setting: class {},
      MarkdownRenderer: {}, Component: class {}, FuzzySuggestModal: class {}, Modal: class {}, requestUrl: () => {},
      parseYaml: () => ({}), stringifyYaml: () => '',
    };
  }
  return origLoad.call(this, request, parent, isMain);
};
const api = require('../main.js')._test;
Module._load = origLoad;

const { ZoteroHTMLConverter, isZoteroClipboardHTML } = api;
const converter = new ZoteroHTMLConverter({ keepCitation: true, storeAnnotationMeta: false });

// 1. Raw Zotero clipboard (span.highlight + data-annotation + span.citation), matching the real sample.
const ann = encodeURIComponent(JSON.stringify({
  attachmentURI: 'http://zotero.org/users/12345678/items/TESTPDF2',
  pageLabel: '2',
  position: { pageIndex: 1, rects: [[170, 408, 340, 422]] },
  citationItem: { uris: ['http://zotero.org/users/12345678/items/TESTREF2'] },
}));
const cit = encodeURIComponent(JSON.stringify({
  citationItems: [{ itemData: { title: '示例教材' } }],
}));
const zoteroRawHtml = `<Version:0.9><p data-pm-slice="1 1 []"><span class="highlight" data-annotation="${ann}">“示例摘录文字”</span> <span class="citation" data-citation="${cit}">(<span class="citation-item">甲 和 乙, 2019, pp. -</span>)</span></p>`;

assert.strictEqual(isZoteroClipboardHTML(zoteroRawHtml), true);
const out1 = converter.convert(zoteroRawHtml).markdown;
console.log('Case 1 (Zotero raw):', out1);
assert.strictEqual(out1, '[“示例摘录文字”](zotero://open/library/items/TESTPDF2?page=2) (甲 和 乙, 2019, pp. -)');

// 2. Better Notes exported HTML (span > a[href^="zotero://"] with data-annotation wrapper).
const bnHtml = `<span data-annotation="${ann}" ztype="zhighlight"><a href="zotero://open/library/items/TESTPDF3?page=1">示例段落文字</a></span> (“示例参考资料”, p. 1)`;
assert.strictEqual(isZoteroClipboardHTML(bnHtml), true);
const out2 = converter.convert(bnHtml).markdown;
console.log('Case 2 (BN HTML):', out2);
assert.strictEqual(out2, '[示例段落文字](zotero://open/library/items/TESTPDF3?page=1) (“示例参考资料”, p. 1)');

// 3. Group library item and annotation key.
const groupAnn = encodeURIComponent(JSON.stringify({
  attachmentURI: 'http://zotero.org/groups/123456/items/ABCDEFGH',
  position: { pageIndex: 4 },
  annotationKey: 'KEY12345',
}));
const out3 = converter.convert(`<span data-annotation="${groupAnn}">群组文字</span>`).markdown;
console.log('Case 3 (Group):', out3);
assert.strictEqual(out3, '[群组文字](zotero://open/groups/123456/items/ABCDEFGH?page=5&annotation=KEY12345)');

// 4. Ordinary web text must not be intercepted.
assert.strictEqual(isZoteroClipboardHTML('<p><a href="https://example.com">普通链接</a></p>'), false);

// 5. Rich formatting + multiple paragraphs around highlights.
const mixed = `<p>前面是普通 <b>加粗</b> 内容。</p><p><span class="highlight" data-annotation="${ann}">第二段引文[重点]</span></p><ul><li>列表一</li><li>列表二</li></ul>`;
const out5 = converter.convert(mixed).markdown;
console.log('Case 5 (Mixed):', JSON.stringify(out5));
assert(out5.includes('[第二段引文\\[重点\\]](zotero://open/library/items/TESTPDF2?page=2)'));
assert(out5.includes('- 列表一'));

const url = 'zotero://open-pdf/library/items/TESTPDF2?page=267&annotation=TESTANN2';
const html = '<p><span class="highlight">“波束”</span> <span class="citation">(甲和乙, 2019, p. 255)</span> 111</p>';
const text = '“波束” ([甲和乙, 2019, p. 255](zotero://select/library/items/TESTREF2)) ([pdf](' + url + ')) 111';
const expected = '[“波束”](' + url + ') (甲和乙, 2019, p. 255) 111';
assert.strictEqual(api.textClips(html,text,true),expected);
assert.strictEqual(api.textClips('',text,true),expected);
assert.strictEqual(api.textClips(html,text,false).replace(/ +/g,' '),'[“波束”](' + url + ') 111');
assert.strictEqual(api.textClips(html+html,text,true),null);
assert(api.textClips(html+html.replace('highlight','underline'),text+'\n'+text.replace('267','268'),true).includes('page=268'));
assert.strictEqual(api.textClips('', '[image] ([pdf](' + url + '))', true),null);
assert.strictEqual(api.textClips('<p>普通文本</p>', '普通文本', true),null);
const plugin=new (require('../main.js'))();
plugin.settings={keepCitation:true,storeAnnotationMeta:false};
function paste(mode,raw,rich) {
  let calls=0, output;
  const handled=plugin.routePaste({editor:{replaceSelection:value=>output=value}},raw,rich,mode,true,()=>calls++);
  assert.strictEqual(calls,handled?1:0);
  return output;
}
assert.strictEqual(paste('default',text,html),expected);
for(const rich of [html,'']) {
  assert.strictEqual(paste('compact',text,rich).replace(/ +/g,' '),'[“波束”]('+url+') 111');
  assert.strictEqual(paste('plain',text,rich),'“波束” 111');
  assert.strictEqual(paste('plain',text+'\n'+text,rich+rich),'“波束” 111\n“波束” 111');
  assert.strictEqual(paste('compact',text+'\n'+text,rich+rich).split(url).length,3);
}
assert.strictEqual(paste('plain','',zoteroRawHtml),'“示例摘录文字”');
assert.strictEqual(paste('compact','',zoteroRawHtml),out1.split(' (')[0]);
assert.strictEqual(paste('plain','',bnHtml),'示例段落文字');
assert.strictEqual(paste('compact','',bnHtml),out2.split(' (')[0]);
assert.strictEqual(paste('default',text,html),expected);
for(const mode of ['compact','plain','default']) {
  assert.strictEqual(paste(mode,'普通文字','<b>普通文字</b>'),undefined);
  assert.strictEqual(paste(mode,'普通文字',''),undefined);
}
const key={ctrlKey:true,key:'V',shiftKey:true,altKey:false};
assert.strictEqual(api.specialPasteMode(key,{}),'plain');
assert.strictEqual(api.specialPasteMode({...key,shiftKey:false,altKey:true},{}),'compact');
assert.strictEqual(api.specialPasteMode({...key,shiftKey:false},{}),null);
assert.strictEqual(api.specialPasteMode(key,{getHotkeys:()=>[{}]}),null);
assert.strictEqual(api.specialPasteMode(key,{bakedHotkeys:[{key:'V',modifiers:'Ctrl,Shift'}]}),null);
const area=api.areaClips('[image] ([pdf]('+url+')) ([书名](zotero://select/library/items/TESTREF2)) 注释')[0];
const outputs=['default','compact','plain'].map(mode=>api.areaOutput(area,Buffer.from('png'),mode,true));
assert(outputs[0].markdown.includes('书名') && outputs[0].markdown.includes(url));
assert(outputs[1].markdown.endsWith(' 注释') && !outputs[1].markdown.includes('书名'));
assert(api.areaTarget(outputs[1].dest.split('/').pop()));
assert(!api.areaTarget(outputs[2].dest.split('/').pop()));
assert(!/注释|书名|zotero:|TESTANN/.test(outputs[2].markdown));
const areaView={editor:{getValue:()=>'',getCursor:()=>({line:0,ch:0}),getLine:()=>'',replaceRange:()=>{}},file:{}};
let areaPasteMode;
plugin.pasteAreas=async (_view,_clips,mode)=>{areaPasteMode=mode;};
assert.strictEqual(plugin.routePaste(areaView,'[image] ([pdf]('+url+'))','', 'plain', true, ()=>{}),true);
assert.strictEqual(areaPasteMode,'plain');
console.log('ALL TESTS PASSED');

