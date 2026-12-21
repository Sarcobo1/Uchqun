import {StyleSheet} from 'react-native';

import type {Theme} from '../../utils/types';

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    card: {
      marginHorizontal: 12,
      marginBottom: 14,
      padding: 14,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.colors.primary,
      backgroundColor: theme.colors.surface,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 8,
    },
    titleRow: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    title: {
      flex: 1,
      fontSize: 14,
      fontFamily: 'Geist-Medium',
      fontWeight: '600',
      color: theme.colors.text,
    },
    dismissBtn: {
      padding: 2,
    },
    body: {
      fontSize: 13,
      fontFamily: 'Geist-Regular',
      color: theme.colors.text,
      lineHeight: 18,
      marginTop: 6,
    },
    supported: {
      fontSize: 11,
      fontFamily: 'Geist-Regular',
      color: theme.colors.onSurfaceVariant,
      lineHeight: 16,
      marginTop: 6,
    },
    cta: {
      alignSelf: 'flex-start',
      marginTop: 10,
      height: 38,
      paddingHorizontal: 16,
      borderRadius: 10,
      backgroundColor: theme.colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    ctaText: {
      fontSize: 13,
      fontFamily: 'Geist-Medium',
      fontWeight: '600',
      color: theme.colors.onPrimary,
    },
  });
