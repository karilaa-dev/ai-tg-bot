import { Highlight, Prism, type PrismTheme } from "prism-react-renderer";
import { sharedStrings, useUiLanguage, type UiLanguage } from "../../i18n.js";
import { CopyButton } from "./copy-button.js";

Prism.languages.blood = {
  comment: /\/\/.*/,
  string: { pattern: /r#"[^]*?"#|"(?:\\.|[^"\\])*"/, greedy: true },
  keyword: /\b(?:assert|break|bundle|catch|const|continue|default|defer|else|ensures|enum|errdefer|extern|fail|fails|fn|for|from|if|impl|in|is|layer|let|loop|match|move|mut|namespace|needs|priv|provide|pub|requires|return|service|struct|test|trait|try|type|view|where|while)\b/,
  builtin: { pattern: /\b(?:bool|str|[iu](?:8|16|32|64)|f(?:32|64))\b/, alias: "keyword" },
  boolean: /\b(?:true|false)\b/,
  number: /\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:[iuf](?:8|16|32|64))?\b/,
};

const theme: PrismTheme = {
  plain: { color: "var(--foreground)", backgroundColor: "transparent" },
  styles: [
    { types: ["comment", "prolog", "doctype", "cdata"], style: { color: "var(--muted-foreground)", fontStyle: "italic" } },
    { types: ["keyword", "selector", "atrule", "important", "tag", "operator"], style: { color: "var(--text-color-kumo-link)" } },
    { types: ["string", "char", "inserted", "url"], style: { color: "var(--text-color-kumo-success)" } },
    { types: ["number", "boolean", "constant", "symbol", "deleted", "regex"], style: { color: "var(--text-color-kumo-danger)" } },
  ],
};

/**
 * `language` is the code's syntax; the interface language comes from context unless `locale` overrides it.
 * `preserveWhitespace` shows and copies raw tool scripts and output exactly instead of trimming Markdown fences.
 */
export function CodeBlock({ code, language, locale, heading, preserveWhitespace = false }: { code: string; heading?: string; language: string; locale?: UiLanguage; preserveWhitespace?: boolean }) {
  const contextLanguage = useUiLanguage();
  const t = sharedStrings(locale ?? contextLanguage);
  const source = preserveWhitespace ? code : code.replace(/^\n+/, "").trimEnd();

  return <div className={preserveWhitespace ? "code-block" : "code-block numbered-code"}>
    <div className="code-block-header">{heading ? <h4>{heading}</h4> : <span>{language}</span>}<CopyButton text={source} variant={preserveWhitespace ? "icon" : "code"} locale={locale} /></div>
    <div className="code-block-viewport" role="region" aria-label={t.codeRegion(language)} tabIndex={0}>
      <Highlight code={source} language={language} theme={theme}>
        {({ tokens, getLineProps, getTokenProps }) => <pre>{tokens.map((line, index) => <div key={index} {...getLineProps({ line })}>{!preserveWhitespace && <span className="code-line-number" aria-hidden="true">{index + 1}</span>}{line.map((token, key) => <span key={key} {...getTokenProps({ token })} />)}</div>)}</pre>}
      </Highlight>
    </div>
  </div>;
}
