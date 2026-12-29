import React, {useContext, useEffect, useState} from 'react';
import {Platform, Pressable, Text, View} from 'react-native';

import AsyncStorage from '@react-native-async-storage/async-storage';
import {observer} from 'mobx-react';

import {SparkleFilledIcon, XIcon} from '../../assets/icons';
import {useTheme} from '../../hooks';
import {t} from '../../locales';
import {isPlusAvailable, openPlus} from '../../services/plus/gate';
import {isMlxEngineAvailable} from '../../services/mlx';
import {findMlxUpsellModel} from '../../services/mlx/compatibility';
import {modelStore, purchaseStore} from '../../store';
import {L10nContext} from '../../utils';

import {createStyles} from './styles';

export const MLX_UPSELL_DISMISSED_KEY = 'mlxUpsellDismissedModelId';

/**
 * Plus recommendation for users whose local model family is supported by the
 * platform's native engine: MLX on iOS. Android uses LiteRT, which is offered
 * directly on Hugging Face model pages. Shown only when the device can run the
 * engine, the user has not bought Plus, and they have not dismissed this model.
 */
export const EngineUpsell: React.FC = observer(() => {
  const theme = useTheme();
  const l10n = useContext(L10nContext);
  const styles = createStyles(theme);

  const engine = 'mlx';
  const copy = l10n.models.mlx.upsell;
  const candidate =
    Platform.OS === 'ios'
      ? findMlxUpsellModel(modelStore.models, modelStore.activeModelId)
      : null;
  const model = candidate?.model;
  const modelId = model?.id;

  const [engineAvailable, setEngineAvailable] = useState(false);
  const [dismissedModelId, setDismissedModelId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (Platform.OS !== 'ios') {
      return;
    }
    isMlxEngineAvailable()
      .then(ok => {
        if (active) {
          setEngineAvailable(ok);
        }
      })
      .catch(() => {
        if (active) {
          setEngineAvailable(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    if (!modelId) {
      return;
    }
    (async () => {
      try {
        const stored = await AsyncStorage.getItem(MLX_UPSELL_DISMISSED_KEY);
        if (active) {
          setDismissedModelId(stored);
        }
      } catch {
        // Dismissal is best-effort; ignore storage errors.
      }
    })();
    return () => {
      active = false;
    };
  }, [modelId]);

  if (
    !engineAvailable ||
    !model ||
    !isPlusAvailable() ||
    purchaseStore.plusUnlocked ||
    dismissedModelId === model.id
  ) {
    return null;
  }

  const handleDismiss = () => {
    setDismissedModelId(model.id);
    AsyncStorage.setItem(MLX_UPSELL_DISMISSED_KEY, model.id).catch(() => {});
  };

  return (
    <View testID={`${engine}-upsell`} style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.titleRow}>
          <SparkleFilledIcon
            width={14}
            height={14}
            fill={theme.colors.secondary}
          />
          <Text style={styles.title}>{t(copy.title, {model: model.name})}</Text>
        </View>
        <Pressable
          testID={`${engine}-upsell-dismiss`}
          accessibilityRole="button"
          accessibilityLabel={copy.dismiss}
          hitSlop={12}
          onPress={handleDismiss}
          style={styles.dismissBtn}>
          <XIcon
            width={16}
            height={16}
            stroke={theme.colors.onSurfaceVariant}
          />
        </Pressable>
      </View>
      <Text style={styles.body}>{copy.body}</Text>
      <Text style={styles.supported}>{copy.supported}</Text>
      <Pressable
        testID={`${engine}-upsell-cta`}
        accessibilityRole="button"
        accessibilityLabel={copy.cta}
        onPress={() => openPlus()}
        style={styles.cta}>
        <Text style={styles.ctaText}>{copy.cta}</Text>
      </Pressable>
    </View>
  );
});
