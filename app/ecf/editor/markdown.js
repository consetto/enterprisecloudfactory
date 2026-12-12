// Markdown as a page shows it (architecture, section 7.17): a file of a repository turned into HTML that
// is safe to put into the page. What is in a repository was written by people and by agents, so
// nothing of it may act in the page: no script, no style, no form, no picture from elsewhere,
// and no link but one to the web, which opens in a tab of its own.
//
// Two things make it safe. HTML written into the file is shown as the text it is, never parsed:
// a browser reports an event handler to the content security policy as soon as it parses one,
// also where it would never run. And what Markdown itself becomes goes through a sanitizer.
import DOMPurify from 'dompurify';
import { Marked } from 'marked';

const AS_TEXT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const markdown = new Marked({
  gfm: true,
  async: false,
  renderer: {
    html: ({ text, block }) => {
      const shown = text.replace(/[&<>"']/g, (sign) => AS_TEXT[sign]);
      return block ? `<p>${shown}</p>\n` : shown;
    },
  },
});

const purify = DOMPurify(window);
const WEB = /^(https?:|mailto:)/i;

purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    // A link inside the repository or to a place in the page would be read as an address of ECF.
    if (WEB.test(node.getAttribute('href') ?? '')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    } else {
      node.removeAttribute('href');
    }
  }
  if (node.tagName === 'INPUT') {
    // The box of a task list, and nothing else that takes input.
    if (node.getAttribute('type') === 'checkbox') node.setAttribute('disabled', '');
    else node.remove();
  }
});

// A picture becomes its description: the page loads nothing from elsewhere.
purify.addHook('uponSanitizeElement', (node, data) => {
  if (data.tagName !== 'img') return;
  const said = node.getAttribute?.('alt') ?? '';
  node.replaceWith(document.createTextNode(said === '' ? '' : `[${said}]`));
});

/** The HTML of a Markdown text, with everything removed that is more than text and structure. */
export function render(text) {
  const html = markdown.parse(text);
  return purify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'video', 'audio', 'iframe'],
    FORBID_ATTR: ['style', 'id', 'name', 'srcset', 'action', 'formaction'],
  });
}
