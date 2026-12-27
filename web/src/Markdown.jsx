import { useMemo } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

marked.setOptions({ gfm: true, breaks: true });

/**
 * Render untrusted Markdown (agent output, workspace files).
 * `assetBase` resolves relative image/link targets, e.g. a chart next to a report.
 */
export default function Markdown({ text, assetBase }) {
  const html = useMemo(() => {
    const clean = DOMPurify.sanitize(marked.parse(text || ''));
    const doc = new DOMParser().parseFromString(clean, 'text/html');
    const isRelative = (v) => v && !/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(v);
    for (const img of doc.querySelectorAll('img')) {
      const src = img.getAttribute('src');
      if (assetBase && isRelative(src)) img.setAttribute('src', assetBase + src.replace(/^\.\//, ''));
      img.setAttribute('loading', 'lazy');
    }
    for (const a of doc.querySelectorAll('a')) {
      const href = a.getAttribute('href');
      if (assetBase && isRelative(href)) a.setAttribute('href', assetBase + href.replace(/^\.\//, ''));
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
    return doc.body.innerHTML;
  }, [text, assetBase]);

  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
