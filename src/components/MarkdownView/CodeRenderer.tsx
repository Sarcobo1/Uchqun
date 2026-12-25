import React from 'react';
import {Text, TextStyle, View} from 'react-native';

import {observer} from 'mobx-react';
import SyntaxHighlighter from 'react-syntax-highlighter';
import {atomOneDark} from 'react-syntax-highlighter/dist/esm/styles/hljs';
import {isDomElement} from 'react-native-render-html';
import type {Element} from '@native-html/transient-render-engine';

import {useTheme} from '../../hooks';
import {modelStore} from '../../store';
import {CodeBlockHeader} from '../CodeBlockHeader';

import {createStyles} from './styles';

// The highlighter paints its own white <pre> background unless overridden.
// The code block supplies the surface background itself.
const TRANSPARENT_PRE = {backgroundColor: 'transparent'} as const;

// Highlight.js class -> RN text style. Only the properties a code view can
// render are kept; the rest of the web CSS is dropped.
const CODE_STYLES: Record<string, TextStyle> = Object.fromEntries(
  Object.entries(atomOneDark as Record<string, React.CSSProperties>).map(
    ([name, css]) => {
      const style: Record<string, unknown> = {};
      if (typeof css.color === 'string') {
        style.color = css.color;
      }
      if (css.fontStyle === 'italic') {
        style.fontStyle = 'italic';
      }
      if (css.fontWeight) {
        style.fontWeight = String(css.fontWeight);
      }
      return [name, style as TextStyle];
    },
  ),
);

type HastNode = {
  value?: unknown;
  properties?: {className?: string | string[]};
  children?: HastNode[];
};

const renderHighlighted = (
  rows: HastNode[],
  keyPrefix: string,
): React.ReactNode[] =>
  rows.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    if (Array.isArray(node.children)) {
      const classes = node.properties?.className;
      const classList = Array.isArray(classes)
        ? classes
        : classes
          ? [classes]
          : [];
      return (
        <Text
          key={key}
          style={[CODE_STYLES.hljs, ...classList.map(c => CODE_STYLES[c])]}>
          {renderHighlighted(node.children, key)}
        </Text>
      );
    }
    return node.value === undefined || node.value === null
      ? null
      : String(node.value);
  });

const domText = (node: unknown): string => {
  if (!node || typeof node !== 'object') {
    return '';
  }
  const data = (node as {data?: unknown}).data;
  if (typeof data === 'string') {
    return data;
  }
  const children = (node as {children?: unknown[]}).children;
  if (!Array.isArray(children)) {
    return '';
  }
  return children.map(domText).join('');
};

const findCodeDom = (node: Element): Element | null => {
  for (const child of node.children || []) {
    if (!isDomElement(child)) {
      continue;
    }
    if (child.tagName === 'code') {
      return child;
    }
    const nested = findCodeDom(child);
    if (nested) {
      return nested;
    }
  }
  return null;
};

/**
 * Renders one fenced code block as plain views and a wrapping text run.
 *
 * The block deliberately contains no nested scroll view. A horizontal
 * ScrollView inside the render-html tree collapsed to zero height on Fabric,
 * which made the whole answer (code, footer and all) invisible with a blank
 * gap under it. Wrapping long lines in a Text keeps the code readable on a
 * phone and the row height honest.
 */
const CodeBlock: React.FC<{language: string; content: string}> = observer(
  ({language, content}) => {
    const theme = useTheme();
    const styles = createStyles(theme);
    const streaming = modelStore.isStreaming;

    return (
      <View style={styles.codeBlock}>
        <CodeBlockHeader language={language} content={content} />
        {streaming ? (
          <Text style={[styles.codeBody, styles.codeText]} selectable={false}>
            {content}
          </Text>
        ) : (
          <SyntaxHighlighter
            language={language}
            style={{}}
            customStyle={TRANSPARENT_PRE}
            PreTag={View}
            CodeTag={View}
            renderer={({rows}: {rows: HastNode[]}) => (
              <Text style={[styles.codeBody, styles.codeText]}>
                {renderHighlighted(rows, 'code')}
              </Text>
            )}>
            {content}
          </SyntaxHighlighter>
        )}
      </View>
    );
  },
);

/**
 * `pre` renderer: a code block is rendered directly as a view, outside the
 * library's inline text run, so nothing inside it depends on text layout.
 */
export const PreRenderer = ({tnode}: any) => {
  const preDOM = tnode?.domNode as Element | null;
  if (!preDOM) {
    return null;
  }
  const codeDOM = findCodeDom(preDOM) ?? preDOM;
  const language =
    (codeDOM.attribs?.class ?? '').replace('language-', '') || 'text';
  return <CodeBlock language={language} content={domText(codeDOM)} />;
};

/**
 * `code` renderer for inline code. Fenced blocks are handled by PreRenderer;
 * this fallback keeps the block path safe if a `pre` wrapper is missing.
 */
export const CodeRenderer = observer(({TDefaultRenderer, ...props}: any) => {
  if (props?.tnode?.parent?.tagName === 'pre') {
    return <PreRenderer {...props} />;
  }
  return <TDefaultRenderer {...props} />;
});
