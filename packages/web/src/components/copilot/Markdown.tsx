import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";

// Inline HTML from the model is allowed but sanitized (no scripts, handlers, iframes, styles).
const schema = { ...defaultSchema, tagNames: [...(defaultSchema.tagNames ?? []), "kbd", "mark", "details", "summary"] };

/** Renders copilot text as GitHub-flavored Markdown (tables, lists, code) plus sanitized HTML. */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, schema]]}
        components={{ a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer noopener" /> }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
