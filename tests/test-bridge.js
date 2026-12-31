'use strict';

const assert = require('assert');
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>');
global.DOMParser = dom.window.DOMParser;
global.Node = dom.window.Node;

const Module = require('module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'obsidian') {
    class Dummy {}
    return {
      Plugin: Dummy, MarkdownView: Dummy, MarkdownRenderer: {}, Component: Dummy,
      Notice: Dummy, PluginSettingTab: Dummy, Setting: Dummy, FuzzySuggestModal: Dummy,
      Modal: Dummy, requestUrl: () => {}, parseYaml: () => ({}), stringifyYaml: () => '',
    };
  }
  return origLoad.call(this, request, parent, isMain);
};
const api = require('../main.js')._test;
Module._load = origLoad;

assert.strictEqual(api.itemUrl('users/0','ABCDEFGH'),'zotero://select/library/items/ABCDEFGH');
assert.strictEqual(api.itemUrl('groups/123','ABCDEFGH',true),'zotero://open-pdf/groups/123/items/ABCDEFGH');
assert.throws(()=>api.itemUrl('groups/123','../a'));
assert.deepStrictEqual(api.compareLines('a\r\nb','\na\nb\n').changes,[]);
assert.deepStrictEqual(api.compareLines('a\nb\nc','a\nx\nc').changes,[['−',2,'b'],['+',2,'x']]);
assert.deepStrictEqual(api.compareLines('a\nb','a\nx\nb').changes,[['+',2,'x']]);
assert.ok(api.compareLines('a\n'.repeat(1100),'b\n'.repeat(1100)).coarse);

const { ZoteroHTMLConverter, transformRenderedDomToNoteHtml, stripBridgeBlock, parsePageLink } = api;

const itemData = {
  id: 'http://zotero.org/users/12345678/items/TESTREF2',
  type: 'book',
  title: '示例教材',
  abstract: 'A'.repeat(3000),
  author: [{ family: '甲', given: '一' }, { family: '乙', given: '二' }],
  issued: { 'date-parts': [[2019]] },
};
const annObj = {
  attachmentURI: 'http://zotero.org/users/12345678/items/TESTPDF2',
  pageLabel: '2',
  position: { pageIndex: 1, rects: [[170.04, 408.2, 340.44, 422.64]] },
  citationItem: { uris: ['http://zotero.org/users/12345678/items/TESTREF2'], locator: '2', itemData },
};
const citObj = {
  citationItems: [{ uris: ['http://zotero.org/users/12345678/items/TESTREF2'], itemData }],
  properties: {},
};

const rootHtml = `<div data-citation-items="${encodeURIComponent(JSON.stringify([{ uris: [itemData.id], itemData }]))}" data-schema-version="9"><h1>材料记录</h1><p>正文：<span class="highlight" data-annotation="${encodeURIComponent(JSON.stringify(annObj))}">示例摘录文字</span> <span class="citation" data-citation="${encodeURIComponent(JSON.stringify(citObj))}">(甲 和 乙, 2019, pp. 2)</span></p><p>手写链接 <a href="zotero://open/library/items/ABCD1234?page=3">第3页说明</a></p></div>`;

// Step 1: Pull conversion
const puller = new ZoteroHTMLConverter({ keepCitation: true, storeAnnotationMeta: true });
const pulled = puller.convert(rootHtml).markdown;
console.log('Pulled Markdown:\n', pulled);
assert(pulled.includes('[示例摘录文字](zotero://open/library/items/TESTPDF2?page=2#za1)'));
assert(pulled.includes('(甲 和 乙, 2019, pp. 2)'));
assert(!pulled.includes('<!--zotero-bridge:'));
assert(!pulled.includes('abstract'), 'Pulled body must not contain abstract text');

// Step 2: Simulate Obsidian MarkdownRenderer DOM output
const rendered = `<p dir="auto">正文：<a href="zotero://open/library/items/TESTPDF2?page=2#za1" class="external-link" rel="noopener nofollow" target="_blank">示例摘录文字</a> (甲 和 乙, 2019, pp. 2)</p>
<p dir="auto">手写链接 <a href="zotero://open/library/items/ABCD1234?page=3" class="external-link" target="_blank">第3页说明</a></p>
<p dir="auto">公式 <span class="math math-inline is-loaded"><mjx-container><mjx-math data-latex="E=mc^2"><mjx-mi>E</mjx-mi></mjx-math></mjx-container></span></p>`;
const { body, keep } = stripBridgeBlock(pulled + '\n' + api.makeBridgeBlock(puller.keep));
assert(keep.ann && keep.ann['1'], 'Metadata map must survive stripBridgeBlock');
assert(!body.includes('zotero-bridge'));

function runPush(mode) {
  const c = new dom.window.DOMParser().parseFromString(`<div id="wrap">${rendered}</div>`, 'text/html').querySelector('#wrap');
  return transformRenderedDomToNoteHtml(c, {
    keep,
    pushMode: mode,
    citationItems: keep.citationItems || [],
    userId: '12345678',
    citationItemByAttachment: {
      ABCD1234: {
        uri: 'http://zotero.org/users/12345678/items/PARENT123',
        itemData: { id: 'http://zotero.org/users/12345678/items/PARENT123', type: 'article-journal', title: '另一篇论文' },
      },
    },
  });
}

// Step 3: Push in native highlight mode
const htmlH = runPush('highlight');
console.log('Pushed (highlight) length:', htmlH.length, 'HTML snippet:\n', htmlH.slice(0, 1400));
const docH = new dom.window.DOMParser().parseFromString(htmlH, 'text/html');
const rootH = docH.body.firstElementChild;
assert.strictEqual(rootH.getAttribute('data-schema-version'), '10');
assert(rootH.hasAttribute('data-citation-items'));
const highlights = rootH.querySelectorAll('span.highlight');
assert.strictEqual(highlights.length, 2, 'Both zotero page links should become native highlights in highlight mode');
const decoded1 = JSON.parse(decodeURIComponent(highlights[0].getAttribute('data-annotation')));
assert.strictEqual(decoded1.attachmentURI, 'http://zotero.org/users/12345678/items/TESTPDF2');
assert.deepStrictEqual(decoded1.position.rects, [[170.04, 408.2, 340.44, 422.64]], 'Exact PDF rect coordinates must be restored from metadata');
assert.strictEqual(decoded1.position.pageIndex, 1);
assert.strictEqual(decoded1.citationItem.uris[0], 'http://zotero.org/users/12345678/items/TESTREF2');

const decoded2 = JSON.parse(decodeURIComponent(highlights[1].getAttribute('data-annotation')));
assert.strictEqual(decoded2.attachmentURI, 'http://zotero.org/users/12345678/items/ABCD1234');
assert.strictEqual(decoded2.position.pageIndex, 2);

assert.strictEqual(highlights[0].textContent, '示例摘录文字');
assert(highlights[0].querySelector('a') === null, 'Highlight span must contain text directly, not nested <a>');
const mathSpan = rootH.querySelector('span.math');
assert(mathSpan && mathSpan.textContent === '$E=mc^2$', 'Math must be clean Zotero span.math');
assert(!htmlH.includes('<mjx-'), 'No MathJax markup should remain');
assert(!htmlH.includes('target='), 'No Obsidian anchor attributes');

// Step 4: Push in plain link mode
const htmlL = runPush('link');
const docL = new dom.window.DOMParser().parseFromString(htmlL, 'text/html');
assert.strictEqual(docL.querySelectorAll('span.highlight').length, 0, 'Link mode must not create highlight spans');
const links = docL.querySelectorAll('a');
assert.strictEqual(links[0].getAttribute('href'), 'zotero://open/library/items/TESTPDF2?page=2', 'Link href must be clean without #za fragment');
assert.strictEqual(links[1].getAttribute('href'), 'zotero://open/library/items/ABCD1234?page=3');
assert(!htmlL.includes('external-link'));

// Step 5: bridge metadata JSON escaping of "--" inside text
assert.strictEqual(parsePageLink('zotero://open/library/items/ABCD1234?page=4#za1').page, 4);
assert.strictEqual(parsePageLink('zotero://open/library/items/ABCD1234?page=4#za1').key, 'ABCD1234');

const area = {...annObj, annotationKey: 'TESTANN3'};
const imageResult = new ZoteroHTMLConverter({
  onImage: key => 'Zotero Notes/attachments/' + key + '.png',
}).convert(`<p><img width="900" height="750" data-attachment-key="TESTIMG2" data-annotation="${encodeURIComponent(JSON.stringify(area))}"></p>`);
assert(imageResult.markdown.includes('Zotero%20Notes/attachments/TESTIMG2.png'));
assert(imageResult.markdown.includes('?page=2&annotation=TESTANN3'));
const imageHost = dom.window.document.createElement('div');
imageHost.innerHTML = '<span class="internal-embed" src="Zotero Notes/attachments/TESTIMG2.png"></span>';
const restored = transformRenderedDomToNoteHtml(imageHost, {
  keep: imageResult.keep, resolveImageKey: img => img.getAttribute('alt'),
});
const restoredImage = new DOMParser().parseFromString(restored, 'text/html').querySelector('img');
assert.strictEqual(restoredImage.getAttribute('data-attachment-key'), 'TESTIMG2');
assert.strictEqual(restoredImage.width, 900);
assert.deepStrictEqual(JSON.parse(decodeURIComponent(restoredImage.dataset.annotation)).position, area.position);
const copied = '[image] ([pdf](zotero://open-pdf/library/items/TESTPDF2?page=265&annotation=TESTANN3))  \r\n([甲和乙, 2019, p. 253](zotero://select/library/items/TESTREF2)) 雷达配置';
const clips = api.areaClips(copied + '\n\n' + copied);
assert.strictEqual(clips.length, 2);
assert.strictEqual(clips[0].citation, '甲和乙, 2019, p. 253');
assert.strictEqual(clips[0].comment, '雷达配置');
assert.strictEqual(api.areaTarget(clips[0].name).url, clips[0].url);
assert.strictEqual(api.areaClips('[image] ordinary image').length, 0);
assert.strictEqual(api.areaTarget('other.png'), null);
const source = api.preparePushSource([
  '$$', 'x+y', '$$- **统计平均**', '![[Pasted image 1.png|450]]',
  '![图](a%20b.png)', '`![[ignored.png]]`', '~~~md', '$$- sample', '![[ignored.png]]', '~~~',
].join('\r\n'));
assert.ok(source.body.includes('x+y\n$$\n\n- **统计平均**'));
assert.ok(source.body.includes('$$- sample'));
assert.deepStrictEqual(source.images, ['Pasted image 1.png', 'a%20b.png']);
assert.throws(() => api.preparePushSource('$$\nx\n$$正文'), /未正确闭合/);
assert.strictEqual(api.preparePushSource('$$x$$\n$$\ny\n$$').body, '$$x$$\n$$\ny\n$$');
const inline = new ZoteroHTMLConverter({onImage: () => 'attachments/inline-abc.png'})
  .convert('<img src="data:image/png;base64,AAAA" data-annotation="' + encodeURIComponent(JSON.stringify(area)) + '">');
assert.ok(inline.markdown.includes('inline-abc.png'));
assert.deepStrictEqual(inline.keep.images['inline-abc.png'].data.position, area.position);
const direct = {type:'highlight', text:'直接摘录', attachmentItemID:1234, pageLabel:'271',
  position:{pageIndex:282,rects:[[1,2,3,4],[5,6,7,8]]}};
function selectionBuffer(a) {
  const data = Buffer.from(JSON.stringify([a]), 'utf16le');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([Buffer.from('zotero/annotation','utf16le'),size,data]);
}
const clipData = selectionBuffer(direct);
assert.deepStrictEqual(api.pdfSelection(clipData,direct.text), direct);
assert.strictEqual(api.pdfSelection(clipData,'普通文本'), null);
assert.strictEqual(api.pdfSelection(clipData.subarray(0,-1),direct.text), null);
assert.strictEqual(api.pdfSelection(selectionBuffer({...direct,id:'ABCDEFGH'}),direct.text), null);
assert.strictEqual(api.pdfSelection(selectionBuffer({...direct,type:'image'}),direct.text), null);
console.log('ALL BRIDGE TESTS PASSED');

async function testSelectionModes() {
  const plugin=new (require('../main.js'))();
  plugin.settings={keepCitation:true,storeAnnotationMeta:false};
  plugin.lastSelectionSource={id:1234,row:{key:'TESTPDF2',title:'示例教材'}};
  const link='[直接摘录](zotero://open-pdf/library/items/TESTPDF2?page=283)';
  assert.strictEqual(await plugin.selectionMarkdown(direct,false),link);
  assert.strictEqual(await plugin.selectionMarkdown(direct,true),link+'（示例教材，第 271 页）');
  const inserted=[];
  const view={editor:{replaceSelection:value=>inserted.push(value)}};
  const originalLoad=Module._load;
  Module._load=function(name,...args) {
    if (name==='electron') return {clipboard:{readBuffer:()=>clipData}};
    return originalLoad.call(this,name,...args);
  };
  try {
    plugin.pasteSelection=(_view,_selection,_raw,keep)=>inserted.push(keep);
    for (const mode of ['plain','compact','default'])
      assert(plugin.routePaste(view,direct.text,'',mode,true,()=>{}));
    assert.deepStrictEqual(inserted,[direct.text,false,true]);
  } finally { Module._load=originalLoad; }
}

async function testDestinations() {
  await testSelectionModes();
  const pick=q=>api.folderChoices(['/','科研/教材','其他'],['其他','旧'], 'Zotero Notes',q);
  assert.deepStrictEqual(pick('').map(r=>r.folder),['Zotero Notes','其他','/','科研/教材']);
  assert.strictEqual(pick('科教')[0].folder,'科研/教材');
  assert.strictEqual(pick('科研/新建')[0].create,true);
  assert.strictEqual(pick('/')[0].folder,'/');
  for(const q of ['../escape','.obsidian/plugins','C:/test','科研/../非法','abc/NUL']) assert.deepStrictEqual(pick(q),[]);
  const Plugin=require('../main.js');
  const plugin=new Plugin(), files=new Map();
  plugin.settings={};
  plugin.app={vault:{
    getMarkdownFiles:()=>[], getAbstractFileByPath:p=>files.get(p),
    getAbstractFileByPathInsensitive:p=>files.get(p),
    createFolder:p=>files.set(p,{children:[]}),
    create:path=>{files.set(path,{path});return files.get(path);}
  }};
  const item={key:'TEST1234',data:{note:'<p>笔记</p>'}};
  plugin.chooseDestination=async()=>null;
  await plugin.pullNoteItemToVault(item,'教材');
  assert.strictEqual(files.size,0);
  let suggested,output;
  plugin.chooseDestination=async name=>{suggested=name;return {folder:'科研/教材',base:'自定义'};};
  plugin.writePulledNoteToFile=async (_,file)=>{output=file.path;};
  plugin.saveSettings=async()=>{};
  await plugin.pullNoteItemToVault(item,'教材');
  assert.strictEqual(suggested,'教材 - 笔记');
  assert(files.has('科研') && files.has('科研/教材'));
  assert.strictEqual(output,'科研/教材/自定义.md');
  await plugin.pullNoteItemToVault(item,'教材');
  assert.strictEqual(output,'科研/教材/自定义 (2).md');
  assert.deepStrictEqual(plugin.settings.recentFolders,['科研/教材']);
  const moved={path:'其他/新名字.md'};
  plugin.app.vault.getMarkdownFiles=()=>[moved];
  plugin.app.metadataCache={getFileCache:()=>({frontmatter:{zotero_note:item.key}})};
  const Modal=Object.getPrototypeOf(Plugin.prototype).constructor;
  Modal.prototype.open=function(){this.choices.find(c=>c.value==='overwrite').onSelect();};
  await plugin.pullNoteItemToVault(item,'教材');
  assert.strictEqual(output,moved.path);
  const tree=['/','科研','科研/教材','科研/教材/章节','其他'];
  assert.deepStrictEqual(api.folderTree(tree,new Set(['/'])).map(r=>r.folder),['/','科研','其他']);
  assert.deepStrictEqual(api.folderTree(tree,new Set(['/','科研'])).map(r=>r.depth),[0,1,2,1]);
  assert.strictEqual(api.folderTree(tree,new Set()).length,1);
  files.set(moved.path,moved);
  moved.basename='新名字';
  let renames=0;
  plugin.app.fileManager={renameFile:async(file,path)=>{
    assert.strictEqual(file,moved);
    assert(!files.has(path));
    files.delete(file.path);file.path=path;files.set(path,file);renames++;
  }};
  Modal.prototype.open=function(){this.choices.find(c=>c.value==='move').onSelect();};
  plugin.writePulledNoteToFile=()=>{throw Error('Move must never import remote content');};
  plugin.chooseDestination=async (name,current)=>{
    assert.strictEqual(name,'新名字');assert.strictEqual(current,'其他');
    return {folder:'科研/教材',base:'自定义'};
  };
  await plugin.pullNoteItemToVault(item,'教材');
  assert.strictEqual(moved.path,'科研/教材/自定义 (3).md');
  plugin.chooseDestination=async()=>null;
  await plugin.moveLinked(moved);
  assert.strictEqual(renames,1);
  plugin.chooseDestination=async()=>({folder:'/',base:'独立笔记'});
  await plugin.moveLinked(moved);
  assert.strictEqual(moved.path,'独立笔记.md');
  assert.strictEqual(renames,2);
  assert.strictEqual(plugin.settings.recentFolders[0],'/');
  console.log('DESTINATION TESTS PASSED');
}
testDestinations().catch(e=>{console.error(e);process.exitCode=1;});

async function testIndex() {
  const client=new api.ZoteroLocalClient({settings:{}});
  const data=(key,title,version=0,parentItem='')=>({key,version,data:{parentItem,itemType:'note',
    note:'<h1>'+title+'</h1><p>preview</p><img src="data:image/png;base64,SECRET">' +
         '<p>'+('x'.repeat(500))+'PRIVATE_TAIL</p>'}});
  const a=data('AAAA1111','Alpha',0,'PARENT11'),b=data('BBBB2222','Beta');
  let notes=[a,b],parentVersion=1,reads=[],parentReads=0;
  client.noteManifest=async()=>notes.map(({key,version,data})=>({key,version,parentItem:data.parentItem}));
  client.indexBatch=async(keys,q)=>{
    if(q.includes('versions')) return {PARENT11:parentVersion};
    if(q.includes('/top')) {
      parentReads++;
      return [{key:'PARENT11',version:parentVersion,data:{title:'Parent '+parentVersion}}];
    }
    reads.push(...keys);
    return notes.filter(n=>keys.includes(n.key));
  };
  let cache=await client.buildIndex(null);
  assert.equal(cache.notes[0].title,'Alpha');
  assert.equal(cache.notes[0].preview.length,65);
  assert(!/SECRET|PRIVATE_TAIL|base64|<img/.test(JSON.stringify(cache)));
  assert.equal(reads.length,2);
  reads=[];
  cache=await client.buildIndex(cache);
  assert.deepStrictEqual(reads,[]);
  assert.equal(parentReads,1);
  notes=[data(b.key,'Moved'),a];
  cache=await client.buildIndex(cache);
  assert.deepStrictEqual(reads,[b.key]);
  assert.equal(cache.notes[0].title,'Moved');
  reads=[];
  parentVersion=2;
  cache=await client.buildIndex(cache);
  assert.equal(cache.parents.PARENT11.title,'Parent 2');
  assert.deepStrictEqual(reads,[]);
  notes=[data('CCCC3333','Third'),data(a.key,'Changed',3)];
  cache=await client.buildIndex(cache);
  assert.deepStrictEqual(cache.notes.map(n=>n.title),['Third','Changed']);
  assert.deepStrictEqual(cache.parents,{});
  const Plugin=require('../main.js'),plugin=new Plugin();
  plugin.settings={};
  plugin.app={loadLocalStorage:()=>cache,saveLocalStorage:(_,v)=>{cache=v;}};
  plugin.invalidateNote(a.key);
  reads=[];
  await client.buildIndex(cache);
  assert.deepStrictEqual(reads,[a.key]);
  client.getItem=async key=>key===a.key?data(a.key,'Newest',4):null;
  plugin.client=client;
  assert.equal((await plugin.freshNote({summary:true,key:a.key})).version,4);
  await assert.rejects(plugin.freshNote({summary:true,key:b.key}),/删除/);
  console.log('INDEX TESTS PASSED');
}
testIndex().catch(e=>{console.error(e);process.exitCode=1;});
