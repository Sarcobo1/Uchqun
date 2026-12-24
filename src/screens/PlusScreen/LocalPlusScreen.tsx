import React, {useContext, useState} from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import {observer} from 'mobx-react';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {CheckBoldIcon, SparkleFilledIcon, XIcon} from '../../assets/icons';
import {useTheme} from '../../hooks';
import {L10nContext} from '../../utils';
import {dismissPlus} from '../../services/plus/gate';
import {localPlan} from '../../services/plus/localPlan';
import type {LocalPlan} from '../../services/plus/localPlan';
import {shippedPlusFeatures} from '../../services/plus/shipped';

import {createStyles} from './styles';

const COMPACT_HEIGHT = 760;

interface LocalPlusScreenProps {
  onClose: () => void;
}

/**
 * Plan chooser for the ungated (local) build. The user picks Oddiy (basic,
 * free) or Plus. The choice is saved on the device and locks or unlocks the
 * Plus features.
 */
export const LocalPlusScreen: React.FC<LocalPlusScreenProps> = observer(
  ({onClose}) => {
    const {height} = useWindowDimensions();
    const theme = useTheme();
    const styles = createStyles(theme, height < COMPACT_HEIGHT);
    const insets = useSafeAreaInsets();
    const l10n = useContext(L10nContext);
    const [selected, setSelected] = useState<LocalPlan>(localPlan.plan);

    const featureCopy = l10n.plus?.features;
    const features = shippedPlusFeatures().map(
      feature => featureCopy?.[feature.id] ?? feature.id,
    );

    const handleConfirm = async () => {
      await localPlan.choose(selected);
      dismissPlus();
    };

    const cardStyle = (active: boolean) => [
      localStyles.card,
      {
        borderRadius: theme.radius.m,
        borderColor: active
          ? theme.colors.onBackground
          : theme.dark
            ? theme.colors.outline
            : theme.colors.surfaceVariant,
        backgroundColor: theme.colors.surface,
        borderWidth: active ? 2 : theme.stroke.sm,
        padding: theme.spacing.m,
        marginBottom: theme.spacing.s,
      },
    ];

    return (
      <View
        testID="local-plus-screen"
        style={[styles.root, {paddingTop: insets.top}]}>
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {paddingBottom: insets.bottom + theme.spacing.s},
          ]}
          bounces={false}>
          <View style={styles.topBar}>
            <View style={styles.eyebrow}>
              <SparkleFilledIcon
                width={14}
                height={14}
                fill={theme.colors.secondary}
              />
              <Text style={styles.eyebrowText}>Uchqun Premium</Text>
            </View>
            <Pressable
              testID="local-plus-close"
              accessibilityRole="button"
              accessibilityLabel={l10n.common.close}
              onPress={onClose}
              style={styles.closeBtn}>
              <XIcon
                width={22}
                height={22}
                stroke={theme.colors.onBackground}
              />
            </Pressable>
          </View>

          <View style={styles.header}>
            <Text accessibilityRole="header" style={styles.headline}>
              Rejani tanlang
            </Text>
            <Text style={styles.subline}>
              Oddiy rejim bepul. Plus qo'shimcha imkoniyatlarni ochadi.
            </Text>
          </View>

          <View accessibilityRole="radiogroup">
            <Pressable
              testID="local-plan-basic"
              accessibilityRole="radio"
              accessibilityState={{checked: selected === 'basic'}}
              onPress={() => setSelected('basic')}
              style={cardStyle(selected === 'basic')}>
              <View style={localStyles.cardHeader}>
                <Text style={styles.tileText}>Oddiy</Text>
                <Text style={styles.statusReady}>Bepul</Text>
              </View>
              <Text style={styles.priceCaption}>
                Asosiy chat, modellar va suhbatlar.
              </Text>
            </Pressable>

            <Pressable
              testID="local-plan-plus"
              accessibilityRole="radio"
              accessibilityState={{checked: selected === 'plus'}}
              onPress={() => setSelected('plus')}
              style={cardStyle(selected === 'plus')}>
              <View style={localStyles.cardHeader}>
                <Text style={styles.tileText}>Plus</Text>
                <Text style={styles.eyebrowText}>Barcha imkoniyatlar</Text>
              </View>
              {features.map(name => (
                <View key={name} style={localStyles.featureRow}>
                  <CheckBoldIcon
                    width={14}
                    height={14}
                    stroke={theme.colors.btnReadyText}
                  />
                  <Text style={styles.statusText}>{name}</Text>
                </View>
              ))}
            </Pressable>
          </View>

          <Pressable
            testID="local-plan-confirm"
            accessibilityRole="button"
            accessibilityLabel={
              selected === 'plus'
                ? "Plus'ni tanlash"
                : 'Oddiy bilan davom etish'
            }
            onPress={handleConfirm}
            style={[styles.primaryBtn, {marginTop: theme.spacing.m}]}>
            <Text style={styles.primaryLabel}>
              {selected === 'plus'
                ? "Plus'ni tanlash"
                : 'Oddiy bilan davom etish'}
            </Text>
          </Pressable>
        </ScrollView>
      </View>
    );
  },
);

const localStyles = StyleSheet.create({
  card: {},
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  featureRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 4,
  },
});
