import {StyleSheet} from 'react-native';
import {Theme} from '../../utils/types';

export const createStyles = ({theme}: {theme: Theme}) =>
  StyleSheet.create({
    container: {
      // No flex: 1. The FlatList content container already centers the
      // empty component vertically.
      alignItems: 'center',
      paddingHorizontal: 28,
      paddingTop: 24,
    },
    headingTitle: {
      fontSize: 30,
      lineHeight: 38,
      fontFamily: 'Geist-Medium',
      fontWeight: '500',
      color: theme.colors.text,
      textAlign: 'center',
      marginBottom: 10,
    },
    headingSubtitle: {
      fontSize: 15,
      lineHeight: 22,
      fontFamily: 'Geist-Regular',
      color: theme.colors.onSurfaceVariant,
      textAlign: 'center',
    },
  });
