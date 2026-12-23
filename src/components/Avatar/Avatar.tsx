import * as React from 'react';
import {Image, StyleSheet, Text, View} from 'react-native';

import {MessageType, Theme} from '../../utils/types';
import {getUserAvatarNameColor, getUserInitials} from '../../utils';
import {LimiGhost} from '../LimiGhost';

// TDOD: Add model name and the user's name?
export const Avatar = React.memo(
  ({
    author,
    currentUserIsAuthor,
    showAvatar,
    showUserAvatars,
    theme,
  }: {
    author: MessageType.Any['author'];
    currentUserIsAuthor: boolean;
    showAvatar: boolean;
    showUserAvatars?: boolean;
    theme: Theme;
  }) => {
    const renderAvatar = () => {
      if (author.imageUrl) {
        return (
          <Image
            accessibilityRole="image"
            testID="avatar-image"
            resizeMode="cover"
            source={{uri: author.imageUrl}}
            style={[styles.image]}
          />
        );
      }

      if (
        !currentUserIsAuthor &&
        (!author.firstName ||
          author.id === 'assistant' ||
          author.firstName === 'Uchqun' ||
          author.firstName === 'Limi')
      ) {
        return (
          <LimiGhost
            size={36}
            state="default"
            label="Uchqun"
            style={styles.ghost}
          />
        );
      }

      const color = getUserAvatarNameColor(
        author,
        theme.colors.userAvatarNameColors,
      );
      const initials = getUserInitials(author);

      return (
        <View style={[styles.avatarBackground, {backgroundColor: color}]}>
          <Text>{initials}</Text>
        </View>
      );
    };

    return !currentUserIsAuthor && showUserAvatars ? (
      <View testID="AvatarContainer">
        {showAvatar ? renderAvatar() : <View style={styles.placeholder} />}
      </View>
    ) : null;
  },
);

const styles = StyleSheet.create({
  ghost: {
    marginRight: 12,
  },
  avatarBackground: {
    alignItems: 'center',
    borderRadius: 16,
    height: 32,
    justifyContent: 'center',
    marginRight: 8,
    width: 32,
  },
  image: {
    alignItems: 'center',
    borderRadius: 16,
    height: 32,
    justifyContent: 'center',
    marginRight: 8,
    width: 32,
  },
  placeholder: {
    width: 48,
  },
});
