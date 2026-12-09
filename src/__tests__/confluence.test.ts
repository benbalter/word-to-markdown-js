import type { Root, RootContent } from 'mdast';
import { toConfluenceWiki, type WikiMarkup } from '../confluence.js';
import convert, { markdownToConfluence } from '../main.js';

describe('toConfluenceWiki', () => {
  it.each([
    ['# Title', 'h1. Title'],
    ['###### Six', 'h6. Six'],
    ['**bold** and _em_ and ~~gone~~', '*bold* and _em_ and -gone-'],
    ['---', '----'],
    ['[site](https://example.com)', '[site|https://example.com]'],
    ['<https://example.com>', '[https://example.com]'],
    ['x<sup>2</sup> H<sub>2</sub>O', 'x{^}2{^} H{~}2{~}O'],
    ['a <sup>2</sup> b', 'a ^2^ b'],
    ['<u>under</u>', '+under+'],
  ])('renders %j as %j', (markdown, expected) => {
    expect(toConfluenceWiki(markdown)).toBe(expected);
  });

  it('braces formatting mid-word, as Confluence requires', () => {
    expect(toConfluenceWiki('un**believ**able')).toBe('un{*}believ{*}able');
  });

  it('escapes prose that would otherwise become markup', () => {
    expect(
      toConfluenceWiki(
        'Use {name} and [x] or a|b. Wow !img! and (i) :) C:\\dir -struck- ',
      ),
    ).toBe(
      'Use &#123;name&#125; and &#91;x&#93; or a\\|b. Wow \\!img! and &#40;i) &#58;) C:&#92;dir \\-struck\\-',
    );
  });

  // Confluence's converter turns a paragraph containing \[ into an
  // "unmigrated wiki markup" block, and reads \{\{x\}\} as monospace.
  it('writes braces and brackets as entities', () => {
    expect(
      toConfluenceWiki('The "[Draft] Notes" folder, items[0], {{name}}'),
    ).toBe(
      'The "&#91;Draft&#93; Notes" folder, items&#91;0&#93;, &#123;&#123;name&#125;&#125;',
    );
  });

  it('breaks up an emoticon in TL;DR without a visible backslash', () => {
    expect(toConfluenceWiki('## TL;DR')).toBe('h2. TL&#59;DR');
  });

  it('leaves hyphenated words and lone dashes alone', () => {
    expect(toConfluenceWiki('word-to-markdown, a - b')).toBe(
      'word-to-markdown, a - b',
    );
  });

  it('escapes a paragraph that would start a list or heading', () => {
    expect(toConfluenceWiki('\\- not a list')).toBe('\\- not a list');
    // Confluence shows the backslash in \\h1., so the h is an entity.
    expect(toConfluenceWiki('h1\\. not a heading')).toBe(
      '&#104;1. not a heading',
    );
    expect(toConfluenceWiki('bq\\. not a quote')).toBe('&#98;q. not a quote');
  });

  it('turns soft line breaks into spaces and hard breaks into newlines', () => {
    expect(toConfluenceWiki('one\ntwo')).toBe('one two');
    expect(toConfluenceWiki('one\\\ntwo')).toBe('one\ntwo');
  });

  it('writes inline code with entities so Confluence reads nothing in it', () => {
    expect(toConfluenceWiki('`a{b}|*c*`')).toBe(
      '{{a&#123;b&#125;&#124;&#42;c&#42;}}',
    );
  });

  it('nests mixed lists with combined markers', () => {
    expect(toConfluenceWiki('- one\n- two\n  1. a\n  2. b\n- three')).toBe(
      '* one\n* two\n*# a\n*# b\n* three',
    );
  });

  it('keeps a list item with several paragraphs on one line', () => {
    expect(toConfluenceWiki('1. first\n\n   more\n2. second')).toBe(
      '# first \\\\ more\n# second',
    );
  });

  // Confluence keeps a block inside the item when it starts on the next line
  // with no blank line before it.
  it('keeps a code block inside its list item', () => {
    expect(toConfluenceWiki('1. step\n\n   ```\n   run\n   ```\n2. next')).toBe(
      '# step\n{noformat}\nrun\n{noformat}\n# next',
    );
  });

  it('keeps quotes, tables, and later text inside their list item', () => {
    expect(
      toConfluenceWiki(
        '- a\n\n  > quoted\n\n  more\n- b\n\n  | x |\n  | - |\n  | 1 |\n\n  - child',
      ),
    ).toBe(
      '* a\n{quote}\nquoted\n{quote}\n\\\\ more\n* b\n||x||\n|1|\n** child',
    );
  });

  it('starts a list item that opens with a block on the marker line', () => {
    expect(toConfluenceWiki('- ```\n  run\n  ```\n- next')).toBe(
      '* {noformat}\nrun\n{noformat}\n* next',
    );
  });

  it('marks task list items', () => {
    expect(toConfluenceWiki('- [ ] open\n- [x] done\n- plain')).toBe(
      '* ☐ open\n* (/) done\n* plain',
    );
  });

  it('writes tables with a header row and line breaks in cells', () => {
    expect(
      toConfluenceWiki(
        '| a | b |\n| - | - |\n| one<br>two | x\\|y |\n|  | z |',
      ),
    ).toBe('||a||b||\n|one \\\\ two|x\\|y|\n| |z|');
  });

  it('uses {code} for languages Confluence knows and {noformat} otherwise', () => {
    expect(toConfluenceWiki('```js\nconst a = {};\n```')).toBe(
      '{code:language=javascript}\nconst a = {};\n{code}',
    );
    expect(toConfluenceWiki('```\nplain {x}\n```')).toBe(
      '{noformat}\nplain {x}\n{noformat}',
    );
    expect(toConfluenceWiki('```brainfuck\n+++\n```')).toBe(
      '{noformat}\n+++\n{noformat}',
    );
  });

  it('keeps code from closing its own block', () => {
    expect(toConfluenceWiki('```\na\n{noformat}\n{html}x{html}\n```')).toBe(
      '{noformat}\na\n{\u200Bnoformat}\n{html}x{html}\n{noformat}',
    );
    expect(toConfluenceWiki('```js\n{code}\n```')).toBe(
      '{code:language=javascript}\n{\u200Bcode}\n{code}',
    );
  });

  it('keeps an image path from breaking out of the image', () => {
    expect(toConfluenceWiki('![](<images/a!b|c d.png>)')).toBe(
      '!a%21b%7Cc%20d.png!',
    );
  });

  it('drops links and images with unsafe schemes, keeping the text', () => {
    expect(toConfluenceWiki('[click](javascript:alert(1))')).toBe('click');
    expect(toConfluenceWiki('[tab](<java\tscript:alert(1)>)')).toBe('tab');
    expect(toConfluenceWiki('[x](https://e.com/a\\b)')).toBe(
      '[x|https://e.com/a%5Cb]',
    );
    expect(toConfluenceWiki('[x](https://e.com/{html})')).toBe(
      '[x|https://e.com/%7Bhtml%7D]',
    );
    expect(toConfluenceWiki('![x](javascript:alert(1))')).toBe('');
    expect(toConfluenceWiki('[mail](mailto:a@example.com) [top](#top)')).toBe(
      '[mail|mailto:a@example.com] [top|#top]',
    );
  });

  it('keeps a LaTeX block verbatim', () => {
    expect(toConfluenceWiki('$$\nx_1^2\n$$')).toBe(
      '{noformat}\n$$\nx_1^2\n$$\n{noformat}',
    );
  });

  it('quotes block quotes', () => {
    expect(toConfluenceWiki('> quoted')).toBe('{quote}\nquoted\n{quote}');
  });

  it('turns GitHub alerts into panels', () => {
    expect(toConfluenceWiki('> [!NOTE]\n> Heads up.')).toBe(
      '{info}\nHeads up.\n{info}',
    );
    expect(toConfluenceWiki('> [!warning]\n> - one\n> - two')).toBe(
      '{warning}\n* one\n* two\n{warning}',
    );
    // Jira has no {info}-style macros, but it has titled panels.
    expect(toConfluenceWiki('> [!TIP]\n> Try it.', { target: 'jira' })).toBe(
      '{panel:title=Tip}\nTry it.\n{panel}',
    );
    // As on GitHub, a marker with text after it is an ordinary quote.
    expect(toConfluenceWiki('> [!NOTE] inline')).toBe(
      '{quote}\n&#91;\\!NOTE&#93; inline\n{quote}',
    );
  });

  it('drops HTML comments, even ones holding a ">"', () => {
    expect(toConfluenceWiki('<!-- a note\nwith > inside -->\n\nText')).toBe(
      'Text',
    );
  });

  it('keeps words apart where block HTML tags are dropped', () => {
    expect(
      toConfluenceWiki('A <details><summary>More</summary>hidden</details> b'),
    ).toMatch(/^A +More +hidden +b$/);
  });

  it('turns footnotes into superscript numbers and trailing notes', () => {
    expect(toConfluenceWiki('Claim.[^1]\n\n[^1]: Source.')).toBe(
      'Claim.^1^\n\n----\n\n^1^ Source.',
    );
  });

  it('names images as attachments, matching image extraction', () => {
    expect(
      toConfluenceWiki(
        '![a chart](data:image/png;base64,AAAA) ![](data:image/jpeg;base64,AAAA) ![](images/image3.gif) ![](https://example.com/x.png)',
      ),
    ).toBe(
      '!image1.png|alt="a chart"! !image2.jpg! !image3.gif! !https://example.com/x.png!',
    );
    // A linked image doesn't shift the numbering of the inline ones.
    expect(
      toConfluenceWiki(
        '![](https://example.com/x.png) ![](data:image/png;base64,AAAA)',
      ),
    ).toBe('!https://example.com/x.png! !image1.png!');
  });

  it('resolves reference links', () => {
    expect(toConfluenceWiki('[site][s]\n\n[s]: https://example.com')).toBe(
      '[site|https://example.com]',
    );
  });
});

describe('transform', () => {
  const raw = (value: string): WikiMarkup => ({ type: 'wikiMarkup', value });

  it('writes wikiMarkup nodes verbatim, inline and as blocks', () => {
    const transform = (tree: Root) => {
      const paragraph = tree.children[0];
      if (paragraph.type !== 'paragraph') throw new Error('expected text');
      paragraph.children.push(
        { type: 'text', value: ' ' },
        raw('{jira:ABC-1}'),
      );
      tree.children.push(raw('{toc}') as RootContent);
    };
    expect(toConfluenceWiki('See', { transform })).toBe(
      'See {jira:ABC-1}\n\n{toc}',
    );
  });

  it('braces formatting around wikiMarkup mid-word', () => {
    const transform = (tree: Root) => {
      const paragraph = tree.children[0];
      if (paragraph.type !== 'paragraph') throw new Error('expected text');
      paragraph.children = [
        { type: 'text', value: 'a' },
        { type: 'strong', children: [raw('{x}')] },
        { type: 'text', value: 'b' },
      ];
    };
    expect(toConfluenceWiki('placeholder', { transform })).toBe('a{*}{x}{*}b');
  });

  // Only a transform can make one: a document's own text or HTML never does.
  it("doesn't let document content through unescaped", () => {
    expect(
      toConfluenceWiki('{jira:ABC-1} <span>{toc}</span>\n\n<div>{toc}</div>'),
    ).toBe('&#123;jira:ABC-1&#125; &#123;toc&#125;\n\n&#123;toc&#125;');
  });
});

describe('markdownToConfluence', () => {
  it('converts a real document', async () => {
    const markdown = await convert('src/__fixtures__/h1.docx');
    expect(await markdownToConfluence(markdown)).toBe(
      toConfluenceWiki(markdown),
    );
    expect(await markdownToConfluence(markdown)).toMatch(/^h1\. /);
  });
});
