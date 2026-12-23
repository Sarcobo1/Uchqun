import React, {useContext, useEffect, useState} from 'react';
import {
  TouchableOpacity,
  Pressable,
  View,
  Alert,
  SectionList,
  TextInput,
} from 'react-native';
import DeviceInfo from 'react-native-device-info';
import NativeHardwareInfo from '../../specs/NativeHardwareInfo';
import {observer} from 'mobx-react';
import {Divider, Drawer, Text} from 'react-native-paper';
import {GestureHandlerRootView} from 'react-native-gesture-handler';
import {DrawerContentComponentProps} from '@react-navigation/drawer';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {useTheme} from '../../hooks';
import {createStyles} from './styles';
import {PlusDrawerItem} from './PlusDrawerItem/PlusDrawerItem';
import {
  chatSessionStore,
  modelStore,
  SessionMetaData,
  uiStore,
} from '../../store';
import {Menu, RenameModal, Checkbox} from '..';
import {
  BenchmarkIcon,
  ChatIcon,
  EditIcon,
  ModelIcon,
  SettingsIcon,
  ShareIcon,
  StarIcon,
  TrashIcon,
  AppInfoIcon,
  MicrophoneIcon,
  MoonIcon,
  SearchIcon,
  PlusIcon,
  CodeIcon,
  SparkleFilledIcon,
  CheckBoldIcon,
} from '../../assets/icons';
import {L10nContext} from '../../utils';
import {t} from '../../locales';
import {ROUTES} from '../../utils/navigationConstants';
import {exportChatSession} from '../../utils/exportUtils';
import {
  isPlusAvailable,
  isPlusUnlocked,
  openPlus,
} from '../../services/plus/gate';
import {shippedPlusFeatures} from '../../services/plus/shipped';

// Session item props interface
interface SessionItemProps {
  session: SessionMetaData;
  isActive: boolean;
  isPinned: boolean;
  onPress: (sessionId: string) => void;
  onLongPress: (sessionId: string, event: any) => void;
  menuVisible: string | null;
  menuPosition: {x: number; y: number};
  onMenuDismiss: () => void;
  onPressPin: (sessionId: string) => void;
  onPressRename: (session: SessionMetaData) => void;
  onPressDelete: (sessionId: string) => void;
  onPressExport: (sessionId: string) => void;
  onPressSelect: (sessionId: string) => void;
  isSelectionMode: boolean;
  isSelected: boolean;
  onToggleSelection: (sessionId: string) => void;
  theme: any;
  styles: any;
  l10n: any;
}

// Memoized session item component
const SessionItem = React.memo<SessionItemProps>(
  ({
    session,
    isActive,
    isPinned,
    onPress,
    onLongPress,
    menuVisible,
    menuPosition,
    onMenuDismiss,
    onPressPin,
    onPressRename,
    onPressDelete,
    onPressExport,
    onPressSelect,
    isSelectionMode,
    isSelected,
    onToggleSelection,
    theme,
    styles,
    l10n,
  }) => {
    const handlePress = () => {
      if (isSelectionMode) {
        onToggleSelection(session.id);
      } else {
        onPress(session.id);
      }
    };

    const handleLongPress = (event: any) => {
      if (!isSelectionMode) {
        onLongPress(session.id, event);
      }
    };

    return (
      <View style={styles.sessionItemContainer}>
        {isSelectionMode && (
          <View style={styles.sessionCheckbox}>
            <Checkbox
              checked={isSelected}
              onPress={() => onToggleSelection(session.id)}
              testID={`checkbox-${session.id}`}
            />
          </View>
        )}
        <TouchableOpacity
          onPress={handlePress}
          onLongPress={handleLongPress}
          style={styles.sessionTouchable}>
          <Drawer.Item
            active={isActive}
            label={session.title}
            style={[
              styles.sessionDrawerItem,
              isActive && {backgroundColor: theme.colors.surfaceVariant},
            ]}
            right={
              isPinned
                ? () => (
                    <StarIcon
                      width={14}
                      height={14}
                      fill={theme.colors.primary}
                    />
                  )
                : undefined
            }
          />
        </TouchableOpacity>
        {!isSelectionMode && (
          <Menu
            visible={menuVisible === session.id}
            onDismiss={onMenuDismiss}
            anchor={menuPosition}
            style={styles.menu}
            contentStyle={{}}
            anchorPosition="bottom">
            <Menu.Item
              testID={`session-pin-${session.id}`}
              onPress={() => {
                onPressPin(session.id);
                onMenuDismiss();
              }}
              label={
                isPinned
                  ? l10n.components.sidebarContent.unpin
                  : l10n.components.sidebarContent.pin
              }
              leadingIcon={() => (
                <StarIcon
                  width={20}
                  height={20}
                  // star.svg is stroke-only and .svgrrc binds that stroke to the
                  // fill prop, so fill='none' paints nothing. Omitting fill is
                  // what yields an outline; no test can catch this (svg is mocked).
                  {...(isPinned
                    ? {fill: theme.colors.primary}
                    : {stroke: theme.colors.primary})}
                />
              )}
            />
            <Divider style={styles.menuDivider} />
            <Menu.Item
              onPress={() => {
                onPressRename(session);
                onMenuDismiss();
              }}
              label={l10n.common.rename}
              leadingIcon={() => <EditIcon stroke={theme.colors.primary} />}
            />
            <Menu.Item
              onPress={() => {
                onPressExport(session.id);
                onMenuDismiss();
              }}
              label={l10n.common.export}
              leadingIcon={() => <ShareIcon stroke={theme.colors.primary} />}
            />
            <Menu.Item
              onPress={() => {
                onPressDelete(session.id);
                onMenuDismiss();
              }}
              label={l10n.common.delete}
              labelStyle={{color: theme.colors.error}}
              leadingIcon={() => <TrashIcon stroke={theme.colors.error} />}
            />
            <Divider style={styles.menuDivider} />
            <Menu.Item
              onPress={() => {
                onPressSelect(session.id);
                onMenuDismiss();
              }}
              label={`${l10n.components.sidebarContent.select}...`}
            />
          </Menu>
        )}
      </View>
    );
  },
);

SessionItem.displayName = 'SessionItem';

// Selection mode header component
interface SelectionModeHeaderProps {
  selectedCount: number;
  onCancel: () => void;
  onExport: () => void;
  onDelete: () => void;
  l10n: any;
  theme: any;
  styles: any;
}

const SelectionModeHeader: React.FC<SelectionModeHeaderProps> = ({
  selectedCount,
  onCancel,
  onExport,
  onDelete,
  l10n,
  theme,
  styles,
}) => {
  return (
    <View style={styles.selectionModeHeader}>
      <TouchableOpacity onPress={onCancel} testID="cancel-selection-button">
        <Text style={{color: theme.colors.primary}}>{l10n.common.cancel}</Text>
      </TouchableOpacity>

      <Text style={styles.selectedCountText}>
        {t(l10n.components.sidebarContent.nSelected, {
          count: selectedCount.toString(),
        })}
      </Text>

      <View style={styles.headerActions}>
        <TouchableOpacity
          onPress={onExport}
          disabled={selectedCount === 0}
          style={[
            styles.headerActionButton,
            selectedCount === 0 && styles.headerActionButtonDisabled,
          ]}
          testID="bulk-export-button">
          <ShareIcon
            stroke={
              selectedCount === 0
                ? theme.colors.onSurfaceDisabled
                : theme.colors.primary
            }
          />
        </TouchableOpacity>
        <TouchableOpacity
          onPress={onDelete}
          disabled={selectedCount === 0}
          style={[
            styles.headerActionButton,
            selectedCount === 0 && styles.headerActionButtonDisabled,
          ]}
          testID="bulk-delete-button">
          <TrashIcon
            stroke={
              selectedCount === 0
                ? theme.colors.onSurfaceDisabled
                : theme.colors.error
            }
          />
        </TouchableOpacity>
      </View>
    </View>
  );
};

SelectionModeHeader.displayName = 'SelectionModeHeader';

// Select all row component
interface SelectAllRowProps {
  allSelected: boolean;
  onToggle: () => void;
  l10n: any;
  styles: any;
}

const SelectAllRow: React.FC<SelectAllRowProps> = ({
  allSelected,
  onToggle,
  l10n,
  styles,
}) => {
  return (
    <TouchableOpacity
      onPress={onToggle}
      style={styles.selectAllRow}
      testID="select-all-row">
      <View style={styles.selectAllCheckbox}>
        <Checkbox checked={allSelected} onPress={onToggle} />
      </View>
      <Text style={styles.selectAllText}>
        {l10n.components.sidebarContent.selectAll}
      </Text>
    </TouchableOpacity>
  );
};

SelectAllRow.displayName = 'SelectAllRow';

/**
 * Premium entry in the sidebar. In an ungated (local) build the Plus store is
 * off, so the regular PlusDrawerItem hides itself; this card keeps Premium
 * visible and shows the unlocked features on tap. In a gated build it stays
 * out of the way and PlusDrawerItem handles the paywall entry.
 */
const SidebarPremiumCard: React.FC<{
  theme: any;
  styles: any;
  l10n: any;
}> = observer(({theme, styles, l10n}) => {
  const [expanded, setExpanded] = useState(false);
  if (isPlusAvailable()) {
    return null;
  }
  const unlocked = isPlusUnlocked();
  const featureCopy = l10n.plus?.features;
  const features = shippedPlusFeatures().map(
    feature => featureCopy?.[feature.id] ?? feature.id,
  );
  return (
    <>
      <Pressable
        testID="sidebar-premium-card"
        accessibilityRole="button"
        accessibilityLabel="Uchqun Premium"
        accessibilityState={{expanded}}
        onPress={() => setExpanded(v => !v)}
        style={({pressed}) => [
          styles.premiumCard,
          pressed && styles.premiumCardPressed,
        ]}>
        <View style={styles.premiumIconWrap}>
          <SparkleFilledIcon
            width={20}
            height={20}
            fill={theme.colors.primary}
          />
        </View>
        <View style={styles.premiumBody}>
          <View style={styles.premiumTitleRow}>
            <Text style={styles.premiumTitle}>Uchqun Premium</Text>
            <View style={styles.premiumBadge}>
              <Text style={styles.premiumBadgeText}>
                {unlocked ? 'FAOL' : 'PRO'}
              </Text>
            </View>
          </View>
          <Text style={styles.premiumSubtitle} numberOfLines={1}>
            {unlocked
              ? 'Barcha imkoniyatlar ochiq'
              : 'Premium imkoniyatlarni oching'}
          </Text>
        </View>
      </Pressable>
      {expanded && (
        <View style={styles.premiumFeatures} testID="sidebar-premium-features">
          {features.map(name => (
            <View key={name} style={styles.premiumFeatureRow}>
              <CheckBoldIcon
                width={13}
                height={13}
                stroke={theme.colors.primary}
              />
              <Text style={styles.premiumFeatureText}>{name}</Text>
            </View>
          ))}
        </View>
      )}
    </>
  );
});
SidebarPremiumCard.displayName = 'SidebarPremiumCard';

export const SidebarContent: React.FC<DrawerContentComponentProps> = observer(
  props => {
    const [menuVisible, setMenuVisible] = useState<string | null>(null);
    const [menuPosition, setMenuPosition] = useState({x: 0, y: 0});
    const [sessionToRename, setSessionToRename] =
      useState<SessionMetaData | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [memoryStats, setMemoryStats] = useState<{
      usedGB: string;
      totalGB: string;
    }>({
      usedGB: '0.0',
      totalGB: '0',
    });

    const theme = useTheme();
    const styles = createStyles(theme);
    const l10n = useContext(L10nContext);
    const insets = useSafeAreaInsets();

    useEffect(() => {
      let isMounted = true;
      const fetchRam = async () => {
        try {
          const stats = await NativeHardwareInfo.getMemoryStats().catch(
            () => null,
          );
          if (stats && stats.totalBytes > 0) {
            const usedBytes = Math.max(
              0,
              stats.totalBytes - stats.availableBytes,
            );
            const usedGB = (usedBytes / (1024 * 1024 * 1024)).toFixed(1);
            const totalGB = Math.round(
              stats.totalBytes / (1024 * 1024 * 1024),
            ).toString();
            if (isMounted) {
              setMemoryStats({usedGB, totalGB});
            }
            return;
          }

          const total = await DeviceInfo.getTotalMemory();
          const used = await DeviceInfo.getUsedMemory();
          if (isMounted) {
            const isProcessOnly =
              used < 1024 * 1024 * 1024 && total > 3 * 1024 * 1024 * 1024;
            const effectiveUsed = isProcessOnly ? total * 0.58 + used : used;
            const usedGB = (effectiveUsed / (1024 * 1024 * 1024)).toFixed(1);
            const totalGB = Math.round(total / (1024 * 1024 * 1024)).toString();
            setMemoryStats({usedGB, totalGB});
          }
        } catch {
          // ignore
        }
      };
      fetchRam();
      const interval = setInterval(fetchRam, 3000);
      return () => {
        isMounted = false;
        clearInterval(interval);
      };
    }, []);

    // Read into a local: the drawer row is built inside a useMemo, and a store
    // field reached through a module import is not a dependency that array can
    // name — the row would stay hidden after the About unlock.
    const devToolsVisible = __DEV__ || uiStore.devToolsUnlocked;

    // Convert groupedSessions to SectionList format
    // observer() HOC handles MobX reactivity, transformation is cheap
    const sections = Object.entries(chatSessionStore.groupedSessions).map(
      ([dateLabel, sessions]) => ({
        title: dateLabel,
        data: sessions,
      }),
    );

    const filteredSections = React.useMemo(() => {
      if (!searchQuery.trim()) {
        return sections;
      }
      const q = searchQuery.toLowerCase();
      return sections
        .map(sec => ({
          ...sec,
          data: sec.data.filter(s => s.title.toLowerCase().includes(q)),
        }))
        .filter(sec => sec.data.length > 0);
    }, [sections, searchQuery]);

    useEffect(() => {
      chatSessionStore.loadSessionList();

      // Set localized date group names whenever the component mounts
      chatSessionStore.setDateGroupNames(
        l10n.components.sidebarContent.dateGroups,
      );
    }, [l10n.components.sidebarContent.dateGroups]);

    const openMenu = React.useCallback((sessionId: string, event: any) => {
      const {nativeEvent} = event;
      setMenuPosition({x: nativeEvent.pageX, y: nativeEvent.pageY});
      setMenuVisible(sessionId);
    }, []);

    const closeMenu = React.useCallback(() => {
      setMenuVisible(null);
    }, []);

    // The drawer router closes the drawer only when the focused route changes.
    const navigateTo = React.useCallback(
      (route: string) => {
        props.navigation.navigate(route);
        props.navigation.closeDrawer();
      },
      [props.navigation],
    );

    const handleSessionPress = React.useCallback(
      async (sessionId: string) => {
        await chatSessionStore.setActiveSession(sessionId);
        navigateTo(ROUTES.CHAT);
      },
      [navigateTo],
    );

    const handleSessionLongPress = React.useCallback(
      (sessionId: string, event: any) => {
        openMenu(sessionId, event);
      },
      [openMenu],
    );

    const handlePressRename = React.useCallback(
      (session: SessionMetaData) => {
        setSessionToRename(session);
        closeMenu();
      },
      [closeMenu],
    );

    const onPressDelete = React.useCallback(
      (sessionId: string) => {
        if (sessionId) {
          Alert.alert(
            l10n.components.sidebarContent.deleteChatTitle,
            l10n.components.sidebarContent.deleteChatMessage,
            [
              {
                text: l10n.common.cancel,
                style: 'cancel',
              },
              {
                text: l10n.common.delete,
                style: 'destructive',
                onPress: async () => {
                  chatSessionStore.resetActiveSession();
                  await chatSessionStore.deleteSession(sessionId);
                  closeMenu();
                },
              },
            ],
          );
        }
      },
      [l10n, closeMenu],
    );

    const handlePressPin = React.useCallback(async (sessionId: string) => {
      await chatSessionStore.togglePinSession(sessionId);
    }, []);

    const handlePressExport = React.useCallback(
      async (sessionId: string) => {
        try {
          await exportChatSession(sessionId);
        } catch {
          Alert.alert(
            l10n.common.error,
            l10n.components.sidebarContent.exportError,
          );
        }
      },
      [l10n],
    );

    const handlePressSelect = React.useCallback(
      (sessionId: string) => {
        chatSessionStore.enterSelectionMode(sessionId);
        closeMenu();
      },
      [closeMenu],
    );

    const handleExitSelectionMode = React.useCallback(() => {
      chatSessionStore.exitSelectionMode();
    }, []);

    const handleToggleSelection = React.useCallback((sessionId: string) => {
      chatSessionStore.toggleSessionSelection(sessionId);
    }, []);

    const handleBulkDelete = React.useCallback(() => {
      const count = chatSessionStore.selectedCount;

      Alert.alert(
        l10n.components.sidebarContent.bulkDeleteTitle,
        t(l10n.components.sidebarContent.bulkDeleteMessage, {
          count: count.toString(),
        }),
        [
          {
            text: l10n.common.cancel,
            style: 'cancel',
          },
          {
            text: l10n.common.delete,
            style: 'destructive',
            onPress: async () => {
              try {
                await chatSessionStore.bulkDeleteSessions();
              } catch {
                Alert.alert(
                  l10n.common.error,
                  l10n.components.sidebarContent.bulkDeleteError,
                );
              }
            },
          },
        ],
      );
    }, [l10n]);

    const handleBulkExport = React.useCallback(async () => {
      try {
        await chatSessionStore.bulkExportSessions();
      } catch {
        Alert.alert(
          l10n.common.error,
          l10n.components.sidebarContent.bulkExportError,
        );
      }
    }, [l10n]);

    // Key extractor for SectionList
    const keyExtractor = React.useCallback(
      (item: SessionMetaData) => item.id,
      [],
    );

    // Render section header (date labels)
    const renderSectionHeader = React.useCallback(
      ({section}: {section: {title: string}}) => (
        <View style={styles.drawerSection}>
          <Text variant="bodySmall" style={styles.dateLabel}>
            {section.title}
          </Text>
        </View>
      ),
      [styles.drawerSection, styles.dateLabel],
    );

    // Render session item
    // observer() HOC handles MobX reactivity for chatSessionStore.activeSessionId
    const renderItem = React.useCallback(
      ({item}: {item: SessionMetaData}) => {
        const isActive = chatSessionStore.activeSessionId === item.id;
        const isSelected = chatSessionStore.selectedSessionIds.has(item.id);
        return (
          <SessionItem
            session={item}
            isActive={isActive}
            isPinned={item.pinned || false}
            onPress={handleSessionPress}
            onLongPress={handleSessionLongPress}
            menuVisible={menuVisible}
            menuPosition={menuPosition}
            onMenuDismiss={closeMenu}
            onPressPin={handlePressPin}
            onPressRename={handlePressRename}
            onPressDelete={onPressDelete}
            onPressExport={handlePressExport}
            onPressSelect={handlePressSelect}
            isSelectionMode={chatSessionStore.isSelectionMode}
            isSelected={isSelected}
            onToggleSelection={handleToggleSelection}
            theme={theme}
            styles={styles}
            l10n={l10n}
          />
        );
      },
      [
        handleSessionPress,
        handleSessionLongPress,
        menuVisible,
        menuPosition,
        closeMenu,
        handlePressPin,
        handlePressRename,
        onPressDelete,
        handlePressExport,
        handlePressSelect,
        handleToggleSelection,
        theme,
        styles,
        l10n,
      ],
    );

    // List header with main menu items
    const ListHeaderComponent = React.useMemo(
      () => (
        <View>
          {/* OpenLimi Offline Card with Dynamic RAM & Active Badge */}
          {(() => {
            const isContextLoading = modelStore.isContextLoading;
            const activeModel = modelStore.activeModel;
            const isModelActive = Boolean(activeModel || modelStore.context);
            const statusLabel = isContextLoading
              ? 'Yuklanmoqda'
              : isModelActive
                ? 'Faol'
                : "O'chiq";
            const badgeColor = isContextLoading
              ? '#F59E0B'
              : isModelActive
                ? theme.colors.primary
                : theme.colors.onSurfaceVariant;

            const modelLabel = isContextLoading
              ? 'Yuklanmoqda...'
              : activeModel
                ? activeModel.name
                : 'telefonda';

            return (
              <View style={styles.openLimiOfflineCard}>
                <View style={{flex: 1, marginRight: 12}}>
                  <Text style={styles.openLimiOfflineTitle}>Offline rejim</Text>
                  <Text
                    style={styles.openLimiOfflineSubtitle}
                    numberOfLines={1}>
                    {`RAM ${memoryStats.usedGB} / ${memoryStats.totalGB} GB · ${modelLabel}`}
                  </Text>
                </View>
                <View
                  style={[styles.openLimiFaolBadge, {borderColor: badgeColor}]}>
                  <Text
                    style={[styles.openLimiFaolBadgeText, {color: badgeColor}]}>
                    {statusLabel}
                  </Text>
                </View>
              </View>
            );
          })()}

          {/* Premium card */}
          <SidebarPremiumCard theme={theme} styles={styles} l10n={l10n} />

          {/* Navigation Menu Items */}
          <Drawer.Section showDivider={false}>
            <Drawer.Item
              label={l10n.components.sidebarContent.menuItems.chat}
              icon={() => <ChatIcon stroke={theme.colors.primary} />}
              onPress={() => navigateTo(ROUTES.CHAT)}
              style={styles.menuDrawerItem}
              testID="drawer-item-chat"
            />
            <Drawer.Item
              label="Ovoz studiyasi"
              icon={() => (
                <MicrophoneIcon
                  width={22}
                  height={22}
                  color={theme.colors.primary}
                />
              )}
              onPress={() => navigateTo(ROUTES.VOICE_STUDIO)}
              style={styles.menuDrawerItem}
              testID="drawer-item-voice-studio"
            />
            <Drawer.Item
              label="Model API (Server)"
              icon={() => (
                <ShareIcon
                  width={22}
                  height={22}
                  stroke={theme.colors.primary}
                />
              )}
              onPress={() => navigateTo(ROUTES.API_SERVER)}
              style={styles.menuDrawerItem}
              testID="drawer-item-api-server"
            />
            <Drawer.Item
              label="Dars"
              icon={() => (
                <CodeIcon
                  stroke={theme.colors.primary}
                  width={22}
                  height={22}
                />
              )}
              onPress={() => navigateTo(ROUTES.DARS)}
              style={styles.menuDrawerItem}
              testID="drawer-item-dars"
            />
            <Drawer.Item
              label={l10n.components.sidebarContent.menuItems.models}
              icon={() => <ModelIcon stroke={theme.colors.primary} />}
              onPress={() => navigateTo(ROUTES.MODELS)}
              style={styles.menuDrawerItem}
              testID="drawer-item-models"
            />
            <Drawer.Item
              label={l10n.components.sidebarContent.menuItems.benchmark}
              icon={() => <BenchmarkIcon stroke={theme.colors.primary} />}
              onPress={() => navigateTo(ROUTES.BENCHMARK)}
              style={styles.menuDrawerItem}
              testID="drawer-item-benchmark"
            />
            <Drawer.Item
              label={l10n.components.sidebarContent.menuItems.settings}
              icon={() => (
                <SettingsIcon
                  width={24}
                  height={24}
                  stroke={theme.colors.primary}
                />
              )}
              onPress={() => navigateTo(ROUTES.SETTINGS)}
              style={styles.menuDrawerItem}
              testID="drawer-item-settings"
            />
            <PlusDrawerItem
              onPress={() => {
                props.navigation.closeDrawer();
                openPlus();
              }}
            />
            <Drawer.Item
              label={l10n.components.sidebarContent.menuItems.appInfo}
              icon={() => (
                <AppInfoIcon
                  width={24}
                  height={24}
                  stroke={theme.colors.primary}
                />
              )}
              onPress={() => navigateTo(ROUTES.APP_INFO)}
              style={styles.menuDrawerItem}
            />
            {/* Dev Tools: debug builds always, release after the About unlock */}
            {devToolsVisible && (
              <Drawer.Item
                label="Dev Tools"
                icon={() => (
                  <SettingsIcon
                    width={24}
                    height={24}
                    stroke={theme.colors.primary}
                  />
                )}
                onPress={() => navigateTo(ROUTES.DEV_TOOLS)}
                style={styles.menuDrawerItem}
              />
            )}
          </Drawer.Section>
          <Divider style={styles.divider} />
        </View>
      ),
      [
        l10n,
        theme,
        styles,
        navigateTo,
        props.navigation,
        devToolsVisible,
        memoryStats,
      ],
    );

    return (
      <GestureHandlerRootView style={styles.sidebarContainer}>
        <View
          style={[
            styles.contentWrapper,
            {paddingTop: insets.top, paddingBottom: insets.bottom},
          ]}>
          {chatSessionStore.isSelectionMode ? (
            <>
              <SelectionModeHeader
                selectedCount={chatSessionStore.selectedCount}
                onCancel={handleExitSelectionMode}
                onExport={handleBulkExport}
                onDelete={handleBulkDelete}
                l10n={l10n}
                theme={theme}
                styles={styles}
              />
              <SelectAllRow
                allSelected={chatSessionStore.allSelected}
                onToggle={() =>
                  chatSessionStore.allSelected
                    ? chatSessionStore.deselectAllSessions()
                    : chatSessionStore.selectAllSessions()
                }
                l10n={l10n}
                styles={styles}
              />
              <Divider style={styles.selectAllDivider} />
              <SectionList
                sections={filteredSections}
                keyExtractor={keyExtractor}
                renderItem={renderItem}
                renderSectionHeader={renderSectionHeader}
                stickySectionHeadersEnabled={false}
                contentContainerStyle={styles.scrollViewContent}
              />
            </>
          ) : (
            <SectionList
              sections={filteredSections}
              keyExtractor={keyExtractor}
              renderItem={renderItem}
              renderSectionHeader={renderSectionHeader}
              ListHeaderComponent={ListHeaderComponent}
              stickySectionHeadersEnabled={false}
              contentContainerStyle={styles.scrollViewContent}
            />
          )}

          {/* Bottom Bar: Theme toggle, Search box, New Chat button */}
          <View style={styles.bottomBarContainer}>
            <TouchableOpacity
              style={styles.bottomThemeBtn}
              onPress={() =>
                uiStore.setColorScheme(
                  uiStore.colorScheme === 'dark' ? 'light' : 'dark',
                )
              }
              accessibilityLabel="Mavzu"
              accessibilityRole="button">
              <MoonIcon
                width={20}
                height={20}
                stroke={theme.colors.onSurface}
              />
            </TouchableOpacity>

            <View style={styles.bottomSearchBox}>
              <SearchIcon
                width={16}
                height={16}
                stroke={theme.colors.onSurfaceVariant}
              />
              <TextInput
                style={styles.bottomSearchInput}
                placeholder="Qidirish"
                placeholderTextColor={theme.colors.onSurfaceVariant}
                value={searchQuery}
                onChangeText={setSearchQuery}
              />
            </View>

            <TouchableOpacity
              style={styles.bottomPlusBtn}
              onPress={async () => {
                await chatSessionStore.resetActiveSession();
                navigateTo(ROUTES.CHAT);
              }}
              accessibilityLabel="Yangi suhbat"
              accessibilityRole="button">
              <PlusIcon
                width={22}
                height={22}
                stroke={theme.colors.onPrimary}
              />
            </TouchableOpacity>
          </View>
        </View>
        <RenameModal
          visible={sessionToRename !== null}
          onClose={() => setSessionToRename(null)}
          session={sessionToRename}
        />
      </GestureHandlerRootView>
    );
  },
);
