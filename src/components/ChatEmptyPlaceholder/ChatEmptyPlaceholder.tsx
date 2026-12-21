import React, {useEffect, useState} from 'react';
import {View, Text} from 'react-native';

import {useTheme} from '../../hooks';
import {createStyles} from './styles';

interface ChatEmptyPlaceholderProps {
  onSelectModel?: () => void;
  bottomComponentHeight?: number;
}

/**
 * Greeting for the real local clock.
 * 05–10 morning, 11–16 day, 17–21 evening, 22–04 night.
 */
export const getTimeGreeting = (date: Date = new Date()): string => {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) {
    return 'Xayrli tong';
  }
  if (hour >= 11 && hour < 17) {
    return 'Xayrli kun';
  }
  if (hour >= 17 && hour < 22) {
    return 'Xayrli kech';
  }
  return 'Xayrli tun';
};

export const ChatEmptyPlaceholder = ({
  bottomComponentHeight = 0,
}: ChatEmptyPlaceholderProps) => {
  const theme = useTheme();
  const styles = createStyles({theme});
  const [now, setNow] = useState(() => new Date());

  // Re-read the clock every minute so the greeting changes with the time.
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60 * 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <View
      style={[styles.container, {paddingBottom: bottomComponentHeight + 24}]}
      testID="chat-empty-placeholder">
      <Text style={styles.headingTitle} testID="home-greeting">
        {getTimeGreeting(now)}
      </Text>
      <Text style={styles.headingSubtitle}>
        OpenLimi’dan xohlagan narsangizni so‘rang yoki vazifa bering.
      </Text>
    </View>
  );
};
