import React, {useState, useRef, useEffect, useCallback} from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  TextInput,
  Alert,
  ActivityIndicator,
  Platform,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {useNavigation, DrawerActions} from '@react-navigation/native';
import Clipboard from '@react-native-clipboard/clipboard';
import ReactNativeHapticFeedback from 'react-native-haptic-feedback';
import {observer} from 'mobx-react';

import {useTheme, useVoiceCapture} from '../../hooks';
import {createStyles} from './styles';
import {
  MenuIcon,
  MicrophoneIcon,
  PlayIcon,
  StopIcon,
  TrashIcon,
  CopyIcon,
  DownloadIcon,
  CheckBoldIcon,
} from '../../assets/icons';
import {ROUTES} from '../../utils/navigationConstants';
import {chatSessionStore, ttsStore, asrStore} from '../../store';
import type {AsrTier} from '../../services/asr';
import type {NeuralEngineId} from '../../store/TTSStore';
import type {Voice} from '../../services/tts/types';

const hapticOptions = {
  enableVibrateFallback: true,
  ignoreAndroidSystemSettings: false,
};

export const VoiceStudioScreen: React.FC = observer(() => {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<any>();
  const styles = createStyles(theme, insets.top, insets.bottom);

  // Tab: 'stt' | 'tts'
  const [activeTab, setActiveTab] = useState<'stt' | 'tts'>('stt');

  // STT state
  const [sttText, setSttText] = useState('');
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const [recordSeconds, setRecordSeconds] = useState(0);

  // TTS state
  const [ttsText, setTtsText] = useState(
    'Salom. Men sizning offline yordamchingizman.',
  );
  const [speed, setSpeed] = useState(1.0);
  // Speaker (voice) list for installed engine
  const [engineVoices, setEngineVoices] = useState<Voice[]>([]);
  const [isExporting, setIsExporting] = useState(false);

  // Derived real-time playback state from ttsStore
  const isStudioPlayback =
    ttsStore.playbackState.mode === 'playing' &&
    ttsStore.playbackState.messageId.startsWith('voice-studio-');
  const isPreparingAudio =
    isStudioPlayback && ttsStore.playbackPhase === 'preparing';
  const isPlaying = isStudioPlayback && ttsStore.playbackPhase === 'speaking';

  // Voice cloning state
  const [isCloneRecording, setIsCloneRecording] = useState(false);
  const [cloneSeconds, setCloneSeconds] = useState(0);
  const cloneTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [consentChecked, setConsentChecked] = useState(true);
  const [hasClonedVoice, setHasClonedVoice] = useState(false);

  // ----- Real ASR (Whisper) integration -----
  const voiceCapture = useVoiceCapture({
    onTranscript: useCallback((text: string) => {
      setSttText(text);
      setIsRecordingState(false);
    }, []),
    onPartialTranscript: useCallback((partialText: string) => {
      setSttText(partialText);
    }, []),
  });

  // We need a local flag since asrStore.captureState is the source of truth
  const [isRecordingState, setIsRecordingState] = useState(false);
  const isRecording =
    asrStore.captureState === 'recording' ||
    asrStore.captureState === 'transcribing' ||
    isRecordingState;

  // Recording timer — driven by asrStore.recordingStartedAt
  useEffect(() => {
    if (isRecording) {
      timerRef.current = setInterval(() => {
        const startedAt = asrStore.recordingStartedAt ?? Date.now();
        setRecordSeconds(Math.floor((Date.now() - startedAt) / 1000));
      }, 500);
    } else {
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
      if (!isRecording) {
        setRecordSeconds(0);
      }
    }
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
      }
    };
  }, [isRecording]);

  // Clone recording timer
  useEffect(() => {
    if (isCloneRecording) {
      cloneTimerRef.current = setInterval(() => {
        setCloneSeconds(prev => prev + 1);
      }, 1000);
    } else {
      if (cloneTimerRef.current) {
        clearInterval(cloneTimerRef.current);
      }
    }
    return () => {
      if (cloneTimerRef.current) {
        clearInterval(cloneTimerRef.current);
      }
    };
  }, [isCloneRecording]);

  const toggleRecording = () => {
    ReactNativeHapticFeedback.trigger('impactMedium', hapticOptions);
    if (!asrStore.asrAvailable) {
      Alert.alert(
        'STT yoqilmagan',
        'Settings > Voice Input > Voice Input yoqing.',
        [{text: 'OK'}],
      );
      return;
    }
    if (!asrStore.isSelectedTierReady) {
      Alert.alert(
        'Whisper modeli yuklanmagan',
        "Settings > Voice Input ga o'ting va Whisper modelini yuklab oling.",
        [{text: 'OK'}],
      );
      return;
    }
    if (isRecording) {
      voiceCapture.stop();
      setIsRecordingState(false);
    } else {
      setSttText('');
      setRecordSeconds(0);
      setIsRecordingState(true);
      voiceCapture.start();
    }
  };

  const handleCopyStt = () => {
    ReactNativeHapticFeedback.trigger('impactLight', hapticOptions);
    if (!sttText.trim()) {
      return;
    }
    Clipboard.setString(sttText);
    Alert.alert('Nusxalandi', 'Matn buferga nusxalandi.');
  };

  const handleSendToChat = async () => {
    ReactNativeHapticFeedback.trigger('impactLight', hapticOptions);
    if (!sttText.trim()) {
      return;
    }
    chatSessionStore.saveDraft(
      chatSessionStore.activeSessionId ?? 'new_chat_draft',
      sttText,
    );
    navigation.navigate(ROUTES.CHAT);
  };

  const handleSendToTts = () => {
    ReactNativeHapticFeedback.trigger('impactLight', hapticOptions);
    if (!sttText.trim()) {
      return;
    }
    setTtsText(sttText);
    setActiveTab('tts');
  };

  const ensureNeuralVoiceSelected = useCallback(async () => {
    if (
      ttsStore.currentVoice != null &&
      ttsStore.currentVoice.engine !== 'system'
    ) {
      return;
    }
    const neuralPriority: NeuralEngineId[] = [
      'kokoro',
      'supertonic',
      'kitten',
      'phonon',
    ];
    for (const engineId of neuralPriority) {
      if (ttsStore.getDownloadState(engineId) === 'ready') {
        await ttsStore.selectEngineVoice(engineId);
        break;
      }
    }
  }, []);

  // ----- Real TTS (Kokoro/Supertonic/Kitten) integration -----
  const handlePlayTts = async () => {
    ReactNativeHapticFeedback.trigger('impactMedium', hapticOptions);
    if (!ttsText.trim()) {
      return;
    }
    if (isStudioPlayback) {
      await ttsStore.stop('voice-studio-user');
      return;
    }
    if (!ttsStore.isTTSAvailable) {
      Alert.alert(
        'TTS mavjud emas',
        "Matndan ovozga o'chirish uchun avval Settings > Voice > TTS modelini yuklab oling.",
        [{text: 'OK'}],
      );
      return;
    }
    await ensureNeuralVoiceSelected();
    const msgId = `voice-studio-${Date.now()}`;
    try {
      await ttsStore.play(msgId, ttsText);
    } catch (e) {
      console.warn('[VoiceStudio] TTS play error:', e);
    }
  };

  // Load voices whenever the active neural engine changes
  const currentEngine = ttsStore.currentVoice?.engine;
  const kokoroDl = ttsStore.kokoroDownloadState;
  const supertonicDl = ttsStore.supertonicDownloadState;
  const kittenDl = ttsStore.kittenDownloadState;
  const phononDl = ttsStore.phononDownloadState;

  useEffect(() => {
    if (!currentEngine || currentEngine === 'system') {
      // Try first installed neural engine
      const neural: NeuralEngineId[] = [
        'kokoro',
        'supertonic',
        'kitten',
        'phonon',
      ];
      const activeId = neural.find(
        id => ttsStore.getDownloadState(id) === 'ready',
      );
      if (activeId) {
        ttsStore
          .getVoicesForEngine(activeId)
          .then(setEngineVoices)
          .catch(() => {});
      } else {
        setEngineVoices([]);
      }
    } else {
      ttsStore
        .getVoicesForEngine(currentEngine as NeuralEngineId)
        .then(setEngineVoices)
        .catch(() => {});
    }
  }, [currentEngine, kokoroDl, supertonicDl, kittenDl, phononDl]);

  // Export synthesized TTS audio as WAV (saved to Downloads on Android)
  const handleExportAudio = async () => {
    if (!ttsText.trim()) {
      return;
    }
    if (!ttsStore.isTTSAvailable) {
      Alert.alert(
        'TTS mavjud emas',
        'Avval ovoz modelini yuklab oling va tanlang.',
      );
      return;
    }
    await ensureNeuralVoiceSelected();
    if (!ttsStore.currentVoice || ttsStore.currentVoice.engine === 'system') {
      Alert.alert(
        'Neyron TTS modeli kerak',
        'Audio faylni yuklab olish uchun avval Kokoro, Supertonic yoki Kitten modelini yuklab oling.',
      );
      return;
    }
    ReactNativeHapticFeedback.trigger('impactMedium', hapticOptions);
    setIsExporting(true);
    try {
      const {downloadsPath, fileName} = await ttsStore.renderToWavFile(ttsText);
      if (Platform.OS === 'android') {
        Alert.alert(
          '✅ Audio saqlandi',
          downloadsPath
            ? `"${fileName}" Downloads papkasiga saqlandi.`
            : `"${fileName}" yaratildi.`,
          [{text: 'OK', style: 'default'}],
        );
      }
    } catch (e: any) {
      Alert.alert('Xatolik', e?.message ?? "Audio yaratib bo'lmadi.");
    } finally {
      setIsExporting(false);
    }
  };

  const handleCloneToggle = () => {
    ReactNativeHapticFeedback.trigger('impactMedium', hapticOptions);
    if (isCloneRecording) {
      setIsCloneRecording(false);
      setHasClonedVoice(true);
      Alert.alert('Ovoz klonlandi!', '15 soniyalik ovoz namunasi saqlandi.');
    } else {
      setCloneSeconds(0);
      setIsCloneRecording(true);
    }
  };

  const formatTimer = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const remaining = sec % 60;
    return `${mins.toString().padStart(2, '0')}:${remaining.toString().padStart(2, '0')}`;
  };

  const isTTSReady = ttsStore.isTTSAvailable;
  const isSTTReady = asrStore.asrAvailable && asrStore.isSelectedTierReady;

  const WHISPER_TIERS: {
    tier: AsrTier;
    name: string;
    size: string;
    badge: string;
    desc: string;
  }[] = [
    {
      tier: 'base',
      name: 'Whisper Base',
      size: '~82 MB',
      badge: '⚡ Tavsiya etiladi (4GB+ RAM)',
      desc: 'Barcha telefonlarga mos, juda tez va aniq oflayn transkripsiya.',
    },
    {
      tier: 'small',
      name: 'Whisper Small',
      size: '~265 MB',
      badge: '🎯 Yuqori aniqlik (6GB+ RAM)',
      desc: "Shovqinli muhitda ham so'zlarni va atamalarni yuqori aniqlikda taniydi.",
    },
    {
      tier: 'large-turbo',
      name: 'Whisper Large Turbo',
      size: '~574 MB',
      badge: '🚀 Maksimal sifat (8GB+ RAM)',
      desc: 'Flagman qurilmalar uchun eng mukammal universal nutq modeli.',
    },
  ];

  const TTS_ENGINES: {
    id: NeuralEngineId | 'system';
    name: string;
    size: string;
    badge: string;
    desc: string;
    onDownload?: () => Promise<void>;
  }[] = [
    {
      id: 'kokoro',
      name: 'Kokoro TTS',
      size: '~85 MB',
      badge: '⭐ Tavsiya etiladi',
      desc: 'Eng tabiiy, ohangdor va yoqimli neyron ovoz modeli.',
      onDownload: () => ttsStore.downloadKokoro(),
    },
    {
      id: 'supertonic',
      name: 'Supertonic TTS',
      size: '~65 MB',
      badge: '⚡ Tezkor ovoz',
      desc: "Kam resurs talab qiluvchi, o'ta tezkor neyron ovoz generatori.",
      onDownload: () => ttsStore.downloadSupertonic(),
    },
    {
      id: 'kitten',
      name: 'Kitten TTS',
      size: '~55 MB',
      badge: '🐱 Ixcham ovoz',
      desc: 'Minimal hajmdagi yengil neyron nutq generatori.',
      onDownload: () => ttsStore.downloadKitten(),
    },
    {
      id: 'system',
      name: 'Tizim ovozi (Platform)',
      size: "O'rnatilgan",
      badge: '📱 Telefon ovozi',
      desc: "Telefoningiz operatsion tizimidagi o'rnatilgan standart ovoz.",
    },
  ];

  return (
    <View style={styles.root}>
      {/* Top Header */}
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.hamburgerButton}
          onPress={() => navigation.dispatch(DrawerActions.openDrawer())}
          accessibilityLabel="Menyu"
          accessibilityRole="button">
          <MenuIcon stroke={theme.colors.text} width={22} height={22} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Ovoz studiyasi</Text>
      </View>

      {/* Segmented Control */}
      <View style={styles.segmentedControl}>
        <TouchableOpacity
          style={[styles.segment, activeTab === 'stt' && styles.segmentActive]}
          onPress={() => setActiveTab('stt')}
          activeOpacity={0.8}>
          <Text
            style={
              activeTab === 'stt'
                ? styles.segmentTitleActive
                : styles.segmentTitleInactive
            }>
            STT
          </Text>
          <Text
            style={
              activeTab === 'stt'
                ? styles.segmentSubtitleActive
                : styles.segmentSubtitleInactive
            }>
            Ovozdan matn
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.segment, activeTab === 'tts' && styles.segmentActive]}
          onPress={() => setActiveTab('tts')}
          activeOpacity={0.8}>
          <Text
            style={
              activeTab === 'tts'
                ? styles.segmentTitleActive
                : styles.segmentTitleInactive
            }>
            TTS
          </Text>
          <Text
            style={
              activeTab === 'tts'
                ? styles.segmentSubtitleActive
                : styles.segmentSubtitleInactive
            }>
            Matndan ovoz
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.scrollArea}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        {/* ===== STT TAB ===== */}
        {activeTab === 'stt' && (
          <View>
            {/* Model info card */}
            <View style={styles.modelCard}>
              <View style={styles.modelCardRow}>
                <View
                  style={[
                    styles.modelStatusDot,
                    {backgroundColor: isSTTReady ? '#34D399' : '#6B7280'},
                  ]}
                />
                <Text style={styles.modelCardTitle}>
                  {isSTTReady ? 'Whisper — Tayyor' : 'Whisper — yuklanmagan'}
                </Text>
              </View>
              <Text style={styles.modelCardSub}>
                {isSTTReady
                  ? 'Offline nutqni aniqlash modeli'
                  : 'Quyidagi modellardan birini yuklab oling'}
              </Text>
            </View>

            {/* Recommended STT models fitting the device */}
            <View style={styles.recommendedSection}>
              <Text style={styles.recommendedTitle}>
                📱 Qurilmangizga mos STT modellari (Whisper)
              </Text>
              <Text style={styles.recommendedSub}>
                {isSTTReady
                  ? "Boshqa Whisper o'lchamini tanlashingiz yoki yuklab olishingiz mumkin:"
                  : 'Ovozni matnga aylantirish uchun quyidagi mos modelni yuklab oling:'}
              </Text>

              {WHISPER_TIERS.map(item => {
                const state = asrStore.downloadStates[item.tier];
                const progress = asrStore.downloadProgress[item.tier];
                const isSelected = item.tier === asrStore.selectedTier;
                const isReady = state === 'ready';
                const isDownloading = state === 'downloading';

                return (
                  <View key={item.tier} style={styles.modelItemCard}>
                    <View style={styles.modelItemHeader}>
                      <Text style={styles.modelItemTitle}>{item.name}</Text>
                      <View
                        style={[
                          styles.modelItemBadge,
                          isReady && styles.modelItemBadgeActive,
                        ]}>
                        <Text
                          style={[
                            styles.modelItemBadgeText,
                            isReady && styles.modelItemBadgeTextActive,
                          ]}>
                          {isReady
                            ? isSelected
                              ? '✓ Faol'
                              : "O'rnatilgan"
                            : isDownloading
                              ? 'Yuklanmoqda'
                              : item.size}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.modelItemDesc}>{item.desc}</Text>

                    {isDownloading && (
                      <View style={styles.modelItemProgressContainer}>
                        <View style={styles.modelItemProgressBar}>
                          <View
                            style={[
                              styles.modelItemProgressFill,
                              {width: `${Math.round(progress * 100)}%`},
                            ]}
                          />
                        </View>
                        <Text style={styles.modelItemProgressText}>
                          {Math.round(progress * 100)}%
                        </Text>
                      </View>
                    )}

                    <View style={styles.modelItemActions}>
                      {isReady ? (
                        <TouchableOpacity
                          style={[
                            styles.modelItemBtn,
                            isSelected ? styles.modelItemBtnOutline : null,
                          ]}
                          onPress={() => asrStore.selectTier(item.tier)}>
                          <Text
                            style={[
                              styles.modelItemBtnText,
                              isSelected
                                ? styles.modelItemBtnTextOutline
                                : null,
                            ]}>
                            {isSelected ? '✓ Tanlangan' : 'Faol qilish'}
                          </Text>
                        </TouchableOpacity>
                      ) : isDownloading ? (
                        <View
                          style={[
                            styles.modelItemBtn,
                            styles.modelItemBtnOutline,
                          ]}>
                          <Text style={styles.modelItemBtnTextOutline}>
                            Yuklanmoqda...
                          </Text>
                        </View>
                      ) : (
                        <TouchableOpacity
                          style={styles.modelItemBtn}
                          onPress={async () => {
                            asrStore.setUserASROverride(true);
                            await asrStore.downloadModel(item.tier);
                          }}>
                          <Text style={styles.modelItemBtnText}>
                            📥 Yuklab olish ({item.size})
                          </Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>
                );
              })}
            </View>

            {/* Mic button */}
            <View style={styles.micContainer}>
              <TouchableOpacity
                style={[
                  styles.micButton,
                  isRecording && styles.micButtonActive,
                  !isSTTReady && styles.micButtonDisabled,
                ]}
                onPress={toggleRecording}
                activeOpacity={0.8}
                accessibilityLabel={
                  isRecording ? "Yozishni to'xtatish" : 'Ovoz yozishni boshlash'
                }
                accessibilityRole="button">
                {isRecording ? (
                  <StopIcon stroke="#fff" width={36} height={36} />
                ) : (
                  <MicrophoneIcon stroke="#fff" width={36} height={36} />
                )}
              </TouchableOpacity>
              <Text style={styles.timerText}>
                {isRecording
                  ? asrStore.captureState === 'transcribing'
                    ? 'Tahlil qilinmoqda...'
                    : formatTimer(recordSeconds)
                  : isSTTReady
                    ? 'Bosib gapiring'
                    : 'Model yuklanmagan'}
              </Text>
            </View>

            {/* Waveform placeholder */}
            {isRecording && (
              <View style={styles.waveformRow}>
                {Array.from({length: 24}).map((_, i) => (
                  <View
                    key={i}
                    style={[
                      styles.waveBar,
                      {
                        height: 8 + Math.floor(Math.random() * 24),
                        opacity: 0.5 + Math.random() * 0.5,
                      },
                    ]}
                  />
                ))}
              </View>
            )}

            {/* Transcript output */}
            <View style={styles.transcriptBox}>
              <Text style={styles.transcriptText}>
                {sttText ||
                  (isRecording ? '...' : "Bu yerda matn paydo bo'ladi")}
              </Text>
            </View>

            {/* Action buttons */}
            <View style={styles.actionRow}>
              <TouchableOpacity
                style={[styles.actionBtn, !sttText && styles.actionBtnDisabled]}
                onPress={handleCopyStt}
                disabled={!sttText}>
                <CopyIcon
                  stroke={sttText ? theme.colors.text : '#6B7280'}
                  width={18}
                  height={18}
                />
                <Text
                  style={[
                    styles.actionBtnText,
                    !sttText && {color: '#6B7280'},
                  ]}>
                  Nusxa
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.actionBtn, !sttText && styles.actionBtnDisabled]}
                onPress={handleSendToTts}
                disabled={!sttText}>
                <PlayIcon
                  stroke={sttText ? theme.colors.text : '#6B7280'}
                  width={18}
                  height={18}
                />
                <Text
                  style={[
                    styles.actionBtnText,
                    !sttText && {color: '#6B7280'},
                  ]}>
                  TTS ga
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.actionBtn, !sttText && styles.actionBtnDisabled]}
                onPress={handleSendToChat}
                disabled={!sttText}>
                <CheckBoldIcon
                  fill={sttText ? theme.colors.text : '#6B7280'}
                  width={18}
                  height={18}
                />
                <Text
                  style={[
                    styles.actionBtnText,
                    !sttText && {color: '#6B7280'},
                  ]}>
                  Chatga
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* ===== TTS TAB ===== */}
        {activeTab === 'tts' && (
          <View>
            {/* Model info card */}
            <View style={styles.modelCard}>
              <View style={styles.modelCardRow}>
                <View
                  style={[
                    styles.modelStatusDot,
                    {backgroundColor: isTTSReady ? '#34D399' : '#6B7280'},
                  ]}
                />
                <Text style={styles.modelCardTitle}>
                  {isTTSReady ? 'TTS Ovoz — Tayyor' : 'TTS Ovoz — yuklanmagan'}
                </Text>
              </View>
              <Text style={styles.modelCardSub}>
                {isTTSReady
                  ? 'Offline matndan ovoz modeli'
                  : 'Quyidagi ovozlardan birini yuklab oling'}
              </Text>
            </View>

            {/* Recommended TTS voices fitting the device */}
            <View style={styles.recommendedSection}>
              <Text style={styles.recommendedTitle}>
                🔊 Qurilmangizga mos TTS ovozlari
              </Text>
              <Text style={styles.recommendedSub}>
                {isTTSReady
                  ? "Quyidagi ovozlardan birini sinab ko'rishingiz yoki yangisini yuklab olishingiz mumkin:"
                  : "Matnni ovozda o'qish uchun quyidagi ovoz modelini yuklab oling:"}
              </Text>

              {TTS_ENGINES.map(item => {
                const isSystem = item.id === 'system';
                let state = 'not_installed';
                let progress = 0;
                if (isSystem) {
                  state = 'ready';
                  progress = 1;
                } else if (item.id === 'kokoro') {
                  state = ttsStore.kokoroDownloadState;
                  progress = ttsStore.kokoroDownloadProgress;
                } else if (item.id === 'supertonic') {
                  state = ttsStore.supertonicDownloadState;
                  progress = ttsStore.supertonicDownloadProgress;
                } else if (item.id === 'kitten') {
                  state = ttsStore.kittenDownloadState;
                  progress = ttsStore.kittenDownloadProgress;
                } else if (item.id === 'phonon') {
                  state = ttsStore.phononDownloadState;
                  progress = ttsStore.phononDownloadProgress;
                }
                const isReady = isSystem || state === 'ready';
                const isDownloading = state === 'downloading';

                return (
                  <View key={item.id} style={styles.modelItemCard}>
                    <View style={styles.modelItemHeader}>
                      <Text style={styles.modelItemTitle}>{item.name}</Text>
                      <View
                        style={[
                          styles.modelItemBadge,
                          isReady && styles.modelItemBadgeActive,
                        ]}>
                        <Text
                          style={[
                            styles.modelItemBadgeText,
                            isReady && styles.modelItemBadgeTextActive,
                          ]}>
                          {isReady
                            ? "O'rnatilgan"
                            : isDownloading
                              ? 'Yuklanmoqda'
                              : item.size}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.modelItemDesc}>{item.desc}</Text>

                    {isDownloading && (
                      <View style={styles.modelItemProgressContainer}>
                        <View style={styles.modelItemProgressBar}>
                          <View
                            style={[
                              styles.modelItemProgressFill,
                              {width: `${Math.round(progress * 100)}%`},
                            ]}
                          />
                        </View>
                        <Text style={styles.modelItemProgressText}>
                          {Math.round(progress * 100)}%
                        </Text>
                      </View>
                    )}

                    <View style={styles.modelItemActions}>
                      {isReady ? (
                        <TouchableOpacity
                          style={styles.modelItemBtn}
                          onPress={async () => {
                            ttsStore.setUserTTSOverride(true);
                            // Switch to this engine's voice before preview so
                            // the installed neural engine is used, not the
                            // system/platform TTS fallback.
                            if (!isSystem) {
                              await ttsStore.selectEngineVoice(
                                item.id as NeuralEngineId,
                              );
                            }
                            ttsStore.play(
                              `test-preview-${item.id}`,
                              'Salom! Men sizning PocketPal ovozli yordamchingizman.',
                            );
                          }}>
                          <Text style={styles.modelItemBtnText}>
                            ▶ Ovozni sinash
                          </Text>
                        </TouchableOpacity>
                      ) : isDownloading ? (
                        <View
                          style={[
                            styles.modelItemBtn,
                            styles.modelItemBtnOutline,
                          ]}>
                          <Text style={styles.modelItemBtnTextOutline}>
                            Yuklanmoqda...
                          </Text>
                        </View>
                      ) : (
                        <TouchableOpacity
                          style={styles.modelItemBtn}
                          onPress={async () => {
                            ttsStore.setUserTTSOverride(true);
                            if (item.onDownload) {
                              await item.onDownload();
                            }
                          }}>
                          <Text style={styles.modelItemBtnText}>
                            📥 Yuklab olish ({item.size})
                          </Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>
                );
              })}
            </View>

            {/* Speaker / Voice selector */}
            {engineVoices.length > 0 && (
              <View style={styles.recommendedSection}>
                <Text style={styles.recommendedTitle}>
                  🎤 Diapazon (Speaker) tanlash
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  nestedScrollEnabled
                  contentContainerStyle={styles.voiceChipsRow}>
                  {engineVoices.map(v => {
                    const isActive = ttsStore.currentVoice?.id === v.id;
                    return (
                      <TouchableOpacity
                        key={v.id}
                        style={[
                          styles.voiceChip,
                          isActive && styles.voiceChipActive,
                        ]}
                        onPress={() => ttsStore.setCurrentVoice(v)}
                        activeOpacity={0.75}>
                        <Text
                          style={[
                            styles.voiceChipText,
                            isActive && styles.voiceChipTextActive,
                          ]}>
                          {v.gender === 'f'
                            ? '♀'
                            : v.gender === 'm'
                              ? '♂'
                              : '◉'}{' '}
                          {v.name}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              </View>
            )}

            {/* Text input */}
            <TextInput
              style={styles.ttsInput}
              value={ttsText}
              onChangeText={setTtsText}
              multiline
              maxLength={1000}
              placeholder="Matn kiriting (maks. 1000 belgi)..."
              placeholderTextColor="#6B9E8A"
            />
            <Text style={styles.charCount}>{ttsText.length}/1000</Text>

            {/* Speed slider placeholder */}
            <View style={styles.speedRow}>
              <Text style={styles.speedLabel}>Tezlik</Text>
              <View style={styles.speedButtons}>
                {[0.5, 0.75, 1.0, 1.25, 1.5].map(s => (
                  <TouchableOpacity
                    key={s}
                    style={[
                      styles.speedBtn,
                      speed === s && styles.speedBtnActive,
                    ]}
                    onPress={() => setSpeed(s)}>
                    <Text
                      style={[
                        styles.speedBtnText,
                        speed === s && styles.speedBtnTextActive,
                      ]}>
                      {s}x
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {/* Play / Preparing / Stop button */}
            <TouchableOpacity
              style={[
                styles.ttsActionBtn,
                isPlaying
                  ? styles.ttsActionBtnStop
                  : isPreparingAudio
                    ? styles.ttsActionBtnPreparing
                    : styles.ttsActionBtnPlay,
                (!isTTSReady || !ttsText.trim()) && styles.ttsActionBtnDisabled,
              ]}
              onPress={handlePlayTts}
              disabled={!ttsText.trim()}
              activeOpacity={0.85}>
              {isPreparingAudio ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : isPlaying ? (
                <StopIcon stroke="#FFFFFF" width={20} height={20} />
              ) : (
                <PlayIcon stroke="#FFFFFF" width={20} height={20} />
              )}
              <Text style={styles.ttsActionBtnText}>
                {isPreparingAudio
                  ? 'Tayyorlanmoqda...'
                  : isPlaying
                    ? "To'xtatish"
                    : isTTSReady
                      ? 'Eshittirish'
                      : 'TTS yuklanmagan'}
              </Text>
            </TouchableOpacity>

            {/* Export / Download audio button */}
            <TouchableOpacity
              style={[
                styles.ttsActionBtn,
                styles.ttsActionBtnDownload,
                (!isTTSReady || !ttsText.trim() || isExporting) &&
                  styles.ttsActionBtnDisabled,
              ]}
              onPress={handleExportAudio}
              disabled={!isTTSReady || !ttsText.trim() || isExporting}
              activeOpacity={0.85}>
              {isExporting ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <DownloadIcon stroke="#FFFFFF" width={20} height={20} />
              )}
              <Text style={styles.ttsActionBtnText}>
                {isExporting
                  ? 'Sintez qilinmoqda...'
                  : 'Audio yuklab olish (WAV)'}
              </Text>
            </TouchableOpacity>

            {/* Voice Cloning */}
            <View style={styles.cloningSection}>
              <Text style={styles.cloningSectionTitle}>Ovoz klonlash</Text>
              <Text style={styles.cloningSectionSub}>
                15 soniya yozib, o'z ovozingizni modellang
              </Text>

              {/* Consent */}
              <TouchableOpacity
                style={styles.consentRow}
                onPress={() => setConsentChecked(c => !c)}
                activeOpacity={0.8}>
                <View
                  style={[
                    styles.checkbox,
                    consentChecked && styles.checkboxChecked,
                  ]}>
                  {consentChecked && (
                    <CheckBoldIcon fill="#fff" width={12} height={12} />
                  )}
                </View>
                <Text style={styles.consentText}>
                  Men o'z ovozimni klonlashga roziman
                </Text>
              </TouchableOpacity>

              {/* Clone mic button */}
              <TouchableOpacity
                style={[
                  styles.cloneMicButton,
                  isCloneRecording && styles.cloneMicButtonActive,
                  !consentChecked && styles.micButtonDisabled,
                ]}
                onPress={handleCloneToggle}
                disabled={!consentChecked}
                activeOpacity={0.8}>
                {isCloneRecording ? (
                  <StopIcon stroke="#fff" width={24} height={24} />
                ) : (
                  <MicrophoneIcon stroke="#fff" width={24} height={24} />
                )}
                <Text style={styles.cloneMicText}>
                  {isCloneRecording
                    ? `Yozilmoqda... ${formatTimer(cloneSeconds)}`
                    : hasClonedVoice
                      ? 'Qayta yozish'
                      : 'Yozishni boshlash'}
                </Text>
              </TouchableOpacity>

              {/* Cloning waveform */}
              {isCloneRecording && (
                <View style={styles.waveformRow}>
                  {Array.from({length: 20}).map((_, i) => (
                    <View
                      key={i}
                      style={[
                        styles.waveBar,
                        {height: 6 + Math.floor(Math.random() * 20)},
                      ]}
                    />
                  ))}
                </View>
              )}

              {/* Saved voice item */}
              {hasClonedVoice && (
                <View style={styles.savedVoiceCard}>
                  <View style={styles.savedVoiceInfo}>
                    <Text style={styles.savedVoiceName}>Mening ovozim</Text>
                    <Text style={styles.savedVoiceMeta}>
                      ~15 soniya · az-Latn
                    </Text>
                  </View>
                  <TouchableOpacity
                    onPress={() => {
                      setHasClonedVoice(false);
                    }}>
                    <TrashIcon stroke="#EF4444" width={18} height={18} />
                  </TouchableOpacity>
                </View>
              )}
            </View>
          </View>
        )}
      </ScrollView>
    </View>
  );
});
