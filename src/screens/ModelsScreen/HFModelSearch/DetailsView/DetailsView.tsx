import React, {useContext, useEffect, useState} from 'react';
import {View, TouchableOpacity, Platform} from 'react-native';

import {Text, Chip, Tooltip, IconButton} from 'react-native-paper';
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
  formatBytes,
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

  // LiteRT-LM bundles are single files, so each `.litertlm` row downloads on
  // its own instead of the whole folder.
  const [litertDownloadingFile, setLitertDownloadingFile] = useState<
    string | null
  >(null);
  const [litertProgress, setLitertProgress] = useState<
    Record<string, number>
  >({});
  const [litertErrors, setLitertErrors] = useState<Record<string, string>>({});

  const alreadyDownloadedEngine =
    engineType !== null &&
    modelStore.models.some(
      m => m.engine === engineType && m.repo === hfModel.id && m.isDownloaded,
    );

  const isLitertDownloaded = (filename: string) =>
    modelStore.models.some(
      m =>
        m.engine === LITERT_ENGINE &&
        m.repo === hfModel.id &&
        m.filename === filename &&
        m.isDownloaded,
    );

  const handleDownloadLitertFile = async (file: ModelFile) => {
    const filename = file.rfilename;
    if (!filename || litertDownloadingFile) {
      return;
    }
    if (isLitertDownloaded(filename)) {
      return;
    }
    if (!isPlusUnlocked()) {
      openPlus({
        onUnlocked: () => {
          handleDownloadLitertFile(file);
        },
      });
      return;
    }
    setLitertDownloadingFile(filename);
    setLitertProgress(prev => ({...prev, [filename]: 0}));
    setLitertErrors(prev => {
      const next = {...prev};
      delete next[filename];
      return next;
    });
    try {
      if (Platform.OS !== 'android') {
        throw new Error(l10n.models.litert.unsupported);
      }
      await modelStore.downloadLitertModelFromHF(
        hfModel.id,
        filename,
        progress => {
          setLitertProgress(prev => ({...prev, [filename]: progress}));
        },
      );
    } catch (e) {
      setLitertErrors(prev => ({
        ...prev,
        [filename]: e instanceof Error ? e.message : String(e),
      }));
    } finally {
      setLitertDownloadingFile(prev => (prev === filename ? null : prev));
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

  const renderLitertFiles = () => {
    if (litertFiles.length === 0) {
      return null;
    }
    return (
      <View style={{paddingHorizontal: 16, paddingBottom: 8}}>
        {litertFiles.map(file => {
          const filename = file.rfilename || '';
          const downloaded = isLitertDownloaded(filename);
          const downloading = litertDownloadingFile === filename;
          const progress = litertProgress[filename] ?? 0;
          const error = litertErrors[filename];
          return (
            <View
              key={filename}
              testID={`litert-file-card-${filename}`}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                padding: 12,
                marginBottom: 8,
                borderRadius: 8,
                backgroundColor: theme.colors.surfaceVariant,
              }}>
              <View style={{flex: 1}}>
                <Text
                  variant="titleSmall"
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  testID={`litert-file-name-${filename}`}>
                  {filename}
                </Text>
                {file.size ? (
                  <Text variant="labelSmall">
                    {formatBytes(file.size, 2, false, true)}
                  </Text>
                ) : null}
                {downloading && (
                  <Text variant="labelSmall">
                    {`${l10n.models.litert.downloading} ${Math.round(
                      progress,
                    )}%`}
                  </Text>
                )}
                {error ? (
                  <Text
                    variant="labelSmall"
                    style={{color: theme.colors.error}}>
                    {error}
                  </Text>
                ) : null}
              </View>
              <IconButton
                testID={`litert-download-${filename}`}
                icon={downloaded ? 'check-circle' : 'download-outline'}
                size={22}
                disabled={downloaded || !!litertDownloadingFile}
                onPress={() => handleDownloadLitertFile(file)}
              />
            </View>
          );
        })}
      </View>
    );
  };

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
        ListHeaderComponent={renderLitertFiles}
        renderScrollComponent={props => <Sheet.ScrollView {...props} />}
        contentContainerStyle={styles.list}
      />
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
