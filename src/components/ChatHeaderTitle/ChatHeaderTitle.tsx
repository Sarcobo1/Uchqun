import React from 'react';
import {View} from 'react-native';
import {observer} from 'mobx-react';
import {Text} from 'react-native-paper';

import {styles} from './styles';
import {chatSessionStore, modelStore} from '../../store';

export const ChatHeaderTitle: React.FC = observer(() => {
  const activeSessionId = chatSessionStore.activeSessionId;
  const activeSession = chatSessionStore.sessions.find(
    session => session.id === activeSessionId,
  );
  const activeModel = modelStore.activeModel;

  return (
    <View style={styles.container}>
      <View style={styles.titleWrapper}>
        <Text numberOfLines={1} variant="titleSmall" style={styles.title}>
          {activeSession?.title || 'Uchqun'}
        </Text>
        {activeModel?.name && (
          <Text numberOfLines={1} variant="bodySmall" style={styles.modelName}>
            {activeModel?.name}
          </Text>
        )}
      </View>
    </View>
  );
});
