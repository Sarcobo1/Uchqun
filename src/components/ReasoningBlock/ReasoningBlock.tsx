import React from 'react';
import {Text, View} from 'react-native';

import {useTheme} from '../../hooks';
import {ThinkingBubble} from '../ThinkingBubble';

interface ReasoningBlockProps {
  text: string;
  maxWidth: number;
  /**
   * When true, the inner ThinkingBubble auto-collapses to its compact
   * text-only row. The user's manual toggle still wins for the bubble's
   * lifetime — see ThinkingBubble's `userToggledRef`.
   */
  autoCollapse?: boolean;
}

const isEmpty = (s: string) => !s || s.trim() === '';

export const ReasoningBlock: React.FC<ReasoningBlockProps> = React.memo(
  ({text, maxWidth, autoCollapse}) => {
    const theme = useTheme();

    if (isEmpty(text)) {
      return null;
    }

    return (
      <ThinkingBubble autoCollapse={autoCollapse}>
        <View style={{maxWidth}} testID="reasoning-text">
          <Text
            style={{
              color: theme.colors.thinkingBubbleText,
              fontSize: 14,
              lineHeight: 20,
            }}>
            {text.trim()}
          </Text>
        </View>
      </ThinkingBubble>
    );
  },
  (prev, next) =>
    prev.text === next.text &&
    prev.maxWidth === next.maxWidth &&
    prev.autoCollapse === next.autoCollapse,
);
