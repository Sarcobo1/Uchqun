import React, {useContext, useEffect, useState} from 'react';
import {View, TouchableOpacity, Platform} from 'react-native';

import {Text, Chip, Tooltip} from 'react-native-paper';
import {BottomSheetFlatList} from '@gorhom/bottom-sheet';

import {ModelTypeTag, Sheet} from '../../../../components';

import {urls} from '../../../../config';
import {useTheme} from '../../../../hooks';

import {createStyles} from './styles';
import {ModelFileCard} from './ModelFileCard';

import {modelStore} from '../../../../store';
import {isPlusUnlocked, openPlus} from '../../../../services/plus/gate';
import {HuggingFaceModel, ModelFile} from '../../../../utils/types';
import {
  extractHFModelTitle,
  formatNumber,
  L10nContext,
  timeAgo,
  isVisionRepo,
  getLLMFiles,
  probeRemoteMTPCapability,
} from '../../../../utils';

interface DetailsViewProps {
  hfModel: HuggingFaceModel;
}

const LITERT_ENGINE = 'litert' as const;

const isLitertFile = (filename: string): boolean =>
  filename.toLowerCase().endsWith('.litertlm');

// Pick the `.litertlm` file that runs best on a phone, so the user does not
// have to choose. Vendor-specific bundles (Tensor, Qualcomm), Mac GPU bundles
// and the web build are skipped. Quantization order: int4 GPU, int4, int8 GPU,
// then int8. Plain names beat experimental v0200/ekv variants.
const pickLitertFile = (files: ModelFile[]): ModelFile | null => {
  const score = (name: string): number => {
    const n = name.toLowerCase();
    if (
      n.includes('google_tensor') ||
      n.includes('qualcomm') ||
      n.includes('sm8850') ||
      n.includes('mac_gpu') ||
      n.includes('web') ||
      n.includes('emulator')
    ) {
      return -1;
    }
    let s = 0;
    if (n.includes('int4_gpu')) {
      s += 100;
    } else if (n.includes('int4')) {
      s += 90;
    } else if (n.includes('int8_gpu')) {
      s += 80;
    } else if (n.includes('int8')) {
      s += 70;
    } else {
      s += 10;
    }
    if (n.includes('v0200')) {
      s -= 30;
    }
    if (n.includes('-vl_') || n.includes('-vl-')) {
      s -= 20;
    }
    if (n.includes('ekv')) {
      s -= 10;
    }
    if (n.includes('composite') || n.includes('fp16')) {
      s -= 5;
    }
    return s;
  };
  const ranked = files
    .map(file => ({file, score: score(file.rfilename || '')}))
    .filter(item => item.score >= 0)
    .sort(
      (a, b) => b.score - a.score || (a.file.size ?? 0) - (b.file.size ?? 0),
    );
  return ranked.length > 0 ? ranked[0].file : null;
};

export const DetailsView = ({hfModel}: DetailsViewProps) => {
  const theme = useTheme();
  const styles = createStyles(theme);
  const l10n = useContext(L10nContext);

  const isVision = isVisionRepo(hfModel.siblings || []);

  const allFiles = hfModel.siblings || [];
  const llmFiles = getLLMFiles(allFiles);
  const ggufFiles = llmFiles.filter(f => !isLitertFile(f.rfilename || ''));
  const litertFiles = llmFiles.filter(f => isLitertFile(f.rfilename || ''));

  const engineType: 'mnn' | 'mlx' | null = (() => {
    const files = allFiles.map(f => (f.rfilename || '').toLowerCase());
    if (files.some(f => f.endsWith('.mnn') || f.endsWith('.weight'))) {
      return Platform.OS === 'android' ? 'mnn' : null;
    }
    if (files.some(f => f.endsWith('.safetensors'))) {
      return Platform.OS === 'ios' ? 'mlx' : null;
    }
    return null;
  })();

  const [isDownloadingFolder, setIsDownloadingFolder] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // LiteRT-LM models are single `.litertlm` files. The best file for a phone
  // is picked automatically and downloaded with one button.
  const litertFile = pickLitertFile(litertFiles);
  const [isDownloadingLitert, setIsDownloadingLitert] = useState(false);
  const [litertProgress, setLitertProgress] = useState(0);
  const [litertError, setLitertError] = useState<string | null>(null);

  const alreadyDownloadedEngine =
    engineType !== null &&
    modelStore.models.some(
      m => m.engine === engineType && m.repo === hfModel.id && m.isDownloaded,
    );

  const isLitertDownloaded = modelStore.models.some(
    m =>
      m.engine === LITERT_ENGINE &&
      m.repo === hfModel.id &&
      m.isDownloaded &&
      isLitertFile(m.filename || ''),
  );

  const handleDownloadLitert = async () => {
    const filename = litertFile?.rfilename;
    if (!filename || isDownloadingLitert || isLitertDownloaded) {
      return;
    }
    if (!isPlusUnlocked()) {
      openPlus({
        onUnlocked: () => {
          handleDownloadLitert();
        },
      });
      return;
    }
    setIsDownloadingLitert(true);
    setLitertProgress(0);
    setLitertError(null);
    try {
      if (Platform.OS !== 'android') {
        throw new Error(l10n.models.litert.unsupported);
      }
      const downloadedModel = await modelStore.downloadLitertModelFromHF(
        hfModel.id,
        filename,
        progress => {
          setLitertProgress(progress);
        },
      );
      // Make the freshly downloaded bundle immediately usable: load it as the
      // active model so it works in any chat without a separate manual step.
      try {
        await modelStore.selectModel(downloadedModel);
      } catch (loadErr) {
        console.warn('[DetailsView] auto-load after download failed:', loadErr);
      }
    } catch (e) {
      setLitertError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsDownloadingLitert(false);
    }
  };

  const handleDownloadFolder = async () => {
    if (!engineType) {
      return;
    }
    if (alreadyDownloadedEngine) {
      setDownloadError('This model is already downloaded.');
      return;
    }
    if (!isPlusUnlocked()) {
      openPlus({
        onUnlocked: () => {
          handleDownloadFolder();
        },
      });
      return;
    }
    setIsDownloadingFolder(true);
    setDownloadProgress(0);
    setDownloadError(null);
    try {
      await modelStore.downloadEngineModelFromHF(hfModel.id, engineType, p => {
        setDownloadProgress(p);
      });
    } catch (e) {
      setDownloadError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsDownloadingFolder(false);
      setDownloadProgress(0);
    }
  };

  const [isMTP, setIsMTP] = useState(false);
  useEffect(() => {
    // A new model must not wear the previous model's badge while its own
    // probe is in flight.
    setIsMTP(false);
    const firstLLM = ggufFiles.find(f => /\.gguf$/i.test(f.rfilename || ''));
    if (!firstLLM) {
      return;
    }
    let cancelled = false;
    const ggufUrl = urls.modelDownloadFile(hfModel.id, firstLLM.rfilename);
    // A probe that could not run stays silent rather than claiming a capability.
    probeRemoteMTPCapability(ggufUrl).then(capability => {
      if (!cancelled) {
        setIsMTP(capability === 'capable');
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hfModel.id]);

  const renderItem = ({item}: {item: ModelFile}) => (
    <ModelFileCard key={item.rfilename} modelFile={item} hfModel={hfModel} />
  );

  return (
    <View style={styles.content}>
      <View style={styles.header}>
        <View style={styles.authorRow}>
          <Text variant="headlineSmall" style={styles.modelAuthor}>
            {hfModel.author}
          </Text>
          {isVision && (
            <ModelTypeTag
              type="vision"
              label={l10n.models?.vision || 'Vision'}
              size="medium"
            />
          )}
          {isMTP && (
            <Chip
              icon="rocket-launch-outline"
              compact
              style={styles.stat}
              textStyle={styles.statText}
              mode="outlined"
              testID="mtp-capability-badge">
              {l10n.models.modelCapabilities.mtp}
            </Chip>
          )}
        </View>
        <View style={styles.titleContainer}>
          <Tooltip title={hfModel.id}>
            <Text
              ellipsizeMode="middle"
              numberOfLines={1}
              variant="headlineSmall"
              style={styles.modelTitle}>
              {extractHFModelTitle(hfModel.id)}
            </Text>
          </Tooltip>
        </View>
        <View style={styles.modelStats}>
          <Chip
            icon="clock"
            compact
            style={styles.stat}
            textStyle={styles.statText}
            mode="outlined">
            {timeAgo(hfModel.lastModified, l10n, 'long')}
          </Chip>
          <Chip
            icon="download"
            compact
            style={styles.stat}
            textStyle={styles.statText}
            mode="outlined">
            {formatNumber(hfModel.downloads, 0)}
          </Chip>
          <Chip
            icon="heart"
            compact
            style={styles.stat}
            textStyle={styles.statText}
            mode="outlined">
            {formatNumber(hfModel.likes, 0)}
          </Chip>
          {hfModel.trendingScore > 20 && (
            <Chip
              icon="trending-up"
              style={styles.stat}
              compact
              mode="outlined">
              🔥
            </Chip>
          )}
        </View>
        <Text variant="titleLarge" style={styles.sectionTitle}>
          {l10n.models.details.title}
        </Text>
      </View>
      <BottomSheetFlatList
        data={ggufFiles}
        keyExtractor={(item: ModelFile) => item.rfilename}
        renderItem={renderItem}
        renderScrollComponent={props => <Sheet.ScrollView {...props} />}
        contentContainerStyle={styles.list}
      />
      {litertFile && (
        <View style={{padding: 16}}>
          <TouchableOpacity
            testID="litert-download-button"
            onPress={handleDownloadLitert}
            disabled={isDownloadingLitert || isLitertDownloaded}
            style={{
              padding: 12,
              backgroundColor: '#4CAF50',
              borderRadius: 8,
              alignItems: 'center',
            }}>
            {isDownloadingLitert ? (
              <Text style={{color: '#fff', fontWeight: 'bold'}}>
                {`${l10n.models.litert.downloading} ${Math.round(
                  litertProgress,
                )}%`}
              </Text>
            ) : isLitertDownloaded ? (
              <Text style={{color: '#fff', fontWeight: 'bold'}}>
                {l10n.models.litert.downloadedTitle}
              </Text>
            ) : (
              <Text style={{color: '#fff', fontWeight: 'bold'}}>
                {l10n.models.litert.download}
              </Text>
            )}
          </TouchableOpacity>
          {litertError ? (
            <Text style={{color: 'red', marginTop: 8}}>{litertError}</Text>
          ) : null}
        </View>
      )}
      {engineType && (
        <View style={{padding: 16}}>
          <TouchableOpacity
            onPress={handleDownloadFolder}
            disabled={isDownloadingFolder || alreadyDownloadedEngine}
            style={{
              padding: 12,
              backgroundColor: '#4CAF50',
              borderRadius: 8,
              alignItems: 'center',
            }}>
            {isDownloadingFolder ? (
              <Text style={{color: '#fff', fontWeight: 'bold'}}>
                {Math.round(downloadProgress)}%
              </Text>
            ) : alreadyDownloadedEngine ? (
              <Text style={{color: '#fff', fontWeight: 'bold'}}>
                Already downloaded
              </Text>
            ) : (
              <Text style={{color: '#fff', fontWeight: 'bold'}}>
                {engineType === 'mnn'
                  ? 'Download as MNN model'
                  : 'Download as MLX model'}
              </Text>
            )}
          </TouchableOpacity>
          {downloadError ? (
            <Text style={{color: 'red', marginTop: 8}}>{downloadError}</Text>
          ) : null}
        </View>
      )}
      {/* TODO: Currently projection models are hidden from UI,
      we should add them to the model card like in a dropdown form.*/}
    </View>
  );
};
