import { expect, it } from 'vitest';
import { projectHtml } from './projection.js';

it('keeps inline images in SVG without activating links or external sources', () => {
  const image = 'data:image/png;base64,Zm9v';
  const doc = projectHtml(`<svg><image href="${image}"/><image xlink:href="${image}"/>
    <image href="file:///img"/><a href="${image}"/><use href="${image}"/></svg>`);
  expect(doc.querySelector('image')?.getAttribute('href')).toBe(image);
  expect(doc.querySelector('image:nth-child(2)')?.getAttribute('xlink:href')).toBe(image);
  expect(doc.querySelectorAll('[href]')).toHaveLength(1);
});

it('preserves the layout, inline assets, local fragments and actual trailing comment in an inert document', () => {
  const image = 'data:image/png;base64,Zm9v';
  const doc =
    projectHtml(`<!doctype html><html dir=rtl lang=en class=site><head><title>Test</title><style>body{color:red}</style></head>
 <body class=post><img src="${image}" srcset="other.png 2x"><a href="#here">Go</a><p id=here><mark data-abyss-id="a" style="color:inherit">Text</mark><style>p{margin:0}</style><!--end-->`);
  expect(doc.defaultView).toBeNull();
  expect(doc.documentElement.className).toBe('site');
  expect(doc.documentElement.dir).toBe('rtl');
  expect(doc.body.className).toBe('post');
  expect(doc.querySelector('img')?.getAttribute('src')).toBe(image);
  expect(doc.querySelector('img')?.hasAttribute('srcset')).toBe(false);
  expect(doc.querySelector('a')?.getAttribute('data-book-href')).toBe('#here');
  expect(doc.querySelector('a')?.hasAttribute('href')).toBe(false);
  expect(doc.querySelector('mark')?.getAttribute('data-abyss-id')).toBe('a');
  expect(doc.querySelector('p')?.lastChild?.nodeType).toBe(Node.COMMENT_NODE);
  expect(doc.head.querySelectorAll('style')).toHaveLength(2);
  expect(doc.body.textContent).toBe('GoText');
  expect(projectHtml('<p>ok</p></body></html><!--end-->').lastChild?.nodeValue).toBe('end');
});

it('removes active markup, navigations and resource loading before import without losing form text', () => {
  const doc =
    projectHtml(`<base href="https://invalid.example/"><link rel="preload" href=x><meta http-equiv=refresh content="0;url=x">
 <body onload="bad()"><script>bad()</script><object data=x></object><embed src=x><iframe srcdoc="bad"></iframe>
 <form action=x><label>Article</label><input autofocus><button formaction=y>Send</button></form>
 <a href="javascript:bad()" ping=x data-book-href="#fake">click</a>
 <svg><script>bad()</script><foreignObject>no</foreignObject><use href="other.svg#x"/><use href="#safe"/><animate/></svg>
 <img src=file:///local onerror=bad()><img src="https://invalid.example/photo"><picture><source srcset=x></picture>
 <div contenteditable tabindex=1>hi</div><template><img src=x></template>`);
  expect(
    doc.querySelector(
      'script,iframe,base,object,form,embed,template,link,meta,animate,foreignObject',
    ),
  ).toBeNull();
  expect(
    doc.querySelector(
      '[src],[srcset],[onload],[onerror],[autofocus],[action],[formaction],[ping],[contenteditable],[data-book-href]',
    ),
  ).toBeNull();
  expect(doc.querySelector('button')?.disabled).toBe(true);
  expect(doc.querySelector('label')?.textContent).toBe('Article');
  expect([...doc.querySelectorAll('[href]')].map((e) => e.getAttribute('href'))).toEqual(['#safe']);
});

it.each([
  '<meta charset=windows-1251>',
  '<meta http-equiv=Content-Type content="text/html; charset=shift_jis">',
])('rejects mismatched encodings %s', (header) => {
  expect(() => projectHtml(`${header}<p>Text`)).toThrow(/UTF-8/u);
  expect(projectHtml('<meta charset=UTF8><p>Text').body.textContent).toBe('Text');
});
