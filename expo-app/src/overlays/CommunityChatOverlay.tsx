import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { MissingSubject, OverlayHeader, OverlayScaffold } from '../components/Overlay';
import { ConfirmIconButton } from '../components/ItemMenu';
import { Avatar, Icon, MicroBadge, Row } from '../components/ui';
import {
  canModerate, canPost, ChatMode, CommunityDetail, CommunityMessage,
  deleteCommunityMessage, fetchCommunity, fetchCommunityMessages, postCommunityMessage, Role,
} from '../lib/communities';
import { currentAppUserId } from '../lib/bookings';
import { messageTime } from '../lib/chat';
import { fetchMembers } from '../lib/communities';
import { analyticsErrorCode, track } from '../lib/analytics';
import { pickAvatar, PickedAvatar } from '../lib/avatars';
import { ChatImage, PendingImage } from '../components/ChatImage';
import { errorMessage, isExplicit, useStore } from '../state/store';
import { initials } from '../state/models';
import { alpha, radii, spacing, useTheme } from '../theme';

// The community's thread.
//
// One screen for both modes. A chatroom and a newsletter differ in exactly one
// thing -- whether an ordinary member may post -- so they are not two screens;
// the composer is either there or replaced by a line saying who may write.

export function CommunityChatOverlay() {
  const { c, t } = useTheme();
  const s = useStore();
  const communityId = s.communityId;

  const [detail, setDetail] = useState<CommunityDetail | null>(null);
  const [messages, setMessages] = useState<CommunityMessage[]>([]);
  const [role, setRole] = useState<Role | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  // A picture waiting to go with the next post.
  const [image, setImage] = useState<PickedAvatar | null>(null);
  // Bumped on each of my own posts: the thread goes to the end for it even
  // when I had scrolled up.
  const [posted, setPosted] = useState(0);

  const load = useCallback(async () => {
    if (!communityId) return;
    setError(null);
    try {
      const found = await fetchCommunity(communityId);
      setDetail(found);
      if (!found) { setMessages([]); return; }
      // The mode says who may post; the member list says which of those I am.
      const [thread, me, people] = await Promise.all([
        fetchCommunityMessages(found.id),
        currentAppUserId().catch(() => null),
        fetchMembers(found.id).catch(() => []),
      ]);
      setMessages(thread);
      setRole(people.find((member) => member.userId === me)?.role ?? null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [communityId]);

  useEffect(() => { void load(); }, [load]);

  const attach = () => void (async () => {
    try {
      const picked = await pickAvatar({ quality: 0.7 });
      if (picked) setImage(picked);
    } catch (e) { setError(errorMessage(e)); }
  })();

  const send = () => void (async () => {
    const body = draft.trim();
    if ((!body && !image) || sending) return;
    setSending(true);
    setError(null);
    try {
      await postCommunityMessage(detail!.id, body, image);
      // Cleared only once it is actually sent: losing what somebody typed
      // because the network dropped is worse than leaving it in the box.
      setDraft('');
      setImage(null);
      setPosted((n) => n + 1);
      await load();
    } catch (e) {
      track('write_failed', { error_code: analyticsErrorCode(e) });
      setError(errorMessage(e));
    } finally { setSending(false); }
  })();

  if (!communityId) {
    return <MissingSubject title="Community" message="No community is open." onBack={s.closeOverlay} />;
  }
  // A failed read is not a deleted community: say so and offer another go.
  if (!loading && !detail && error) {
    return <MissingSubject title="Community" message={error} onBack={s.closeOverlay} onRetry={() => { setLoading(true); void load(); }} />;
  }
  if (!loading && !detail) {
    return <MissingSubject title="Community" message="This community is no longer listed." onBack={s.closeOverlay} />;
  }
  if (!loading && !role) {
    return (
      <MissingSubject
        title={detail?.name ?? 'Community'}
        message="Only members can read this community's thread. Join it first."
        onBack={s.closeOverlay}
      />
    );
  }

  const mode: ChatMode = detail?.chatMode ?? 'chatroom';
  const mayPost = canPost(mode, role);
  const blocked = isExplicit(draft);

  return (
    <OverlayScaffold
      stickToEnd
      endKey={posted}
      header={(
        <OverlayHeader
          title={detail?.name ?? 'Community'}
          subtitle={mode === 'newsletter' ? 'Announcements' : 'Everyone can post'}
          onBack={s.closeOverlay}
        />
      )}
      bottomBar={(
        <View>
      {error && (
        <Text accessibilityRole="alert"
          style={[t.bodySm, { color: c.danger, paddingHorizontal: spacing.screen, paddingBottom: 8 }]}>
          {error}
        </Text>
      )}

      <View style={{
        borderTopColor: c.line, borderTopWidth: 1, backgroundColor: c.bg, padding: 12,
      }}>
        {mayPost && image && <PendingImage uri={image.uri} onRemove={() => setImage(null)} />}
        {mayPost ? (
          <Row gap={10} style={{ alignItems: 'flex-end' }}>
            <Pressable
              onPress={attach}
              disabled={sending}
              accessibilityRole="button"
              accessibilityLabel="Add a photo"
              style={{
                width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center',
                backgroundColor: c.surface, borderColor: c.line, borderWidth: 1,
              }}
            >
              <Icon name="image" size={18} color={c.txt2} />
            </Pressable>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              multiline
              editable={!sending}
              maxLength={2000}
              placeholder={mode === 'newsletter' ? 'Write an announcement' : 'Say something'}
              placeholderTextColor={c.txt3}
              accessibilityLabel={mode === 'newsletter' ? 'Write an announcement' : 'Write a message'}
              style={[t.body, {
                flex: 1, color: c.txt, backgroundColor: c.surface,
                borderColor: c.line, borderWidth: 1, borderRadius: radii.input,
                paddingHorizontal: 14, paddingVertical: 10, minHeight: 48, maxHeight: 120,
              }]}
            />
            <Pressable
              onPress={send}
              disabled={(!draft.trim() && !image) || sending || blocked}
              accessibilityRole="button"
              accessibilityLabel="Send"
              accessibilityState={{ disabled: (!draft.trim() && !image) || sending || blocked }}
              style={{
                width: 48, height: 48, borderRadius: 24,
                alignItems: 'center', justifyContent: 'center',
                backgroundColor: (draft.trim() || image) && !blocked ? c.volt : c.surface2,
              }}
            >
              <Icon name="send" size={18} color={(draft.trim() || image) && !blocked ? c.ink : c.txt3} />
            </Pressable>
          </Row>
        ) : (
          // Not an error, and not a disabled box. A member of an
          // announcements-only community is not failing at anything.
          <Row gap={8} style={{ alignItems: 'center' }}>
            <Icon name="volume-2" size={16} color={c.txt3} />
            <Text style={[t.bodySm, { color: c.txt2, flex: 1 }]}>
              Announcements only. Admins and moderators post here.
            </Text>
          </Row>
        )}
        {blocked && (
          <Text accessibilityRole="alert" style={[t.caption, { color: c.danger, marginTop: 8 }]}>
            Contains blocked content. Edit it to send; nothing has been posted.
          </Text>
        )}
      </View>
        </View>
      )}
    >
      <View style={{ padding: spacing.screen, gap: 12 }}>
        {loading && (
          <Text accessibilityLiveRegion="polite" style={[t.bodySm, { color: c.txt3 }]}>
            Loading the thread…
          </Text>
        )}
        {!loading && messages.length === 0 && (
          <Text style={[t.bodySm, { color: c.txt3 }]}>
            {mode === 'newsletter'
              ? 'No announcements yet.'
              : 'Nothing here yet. Say the first thing.'}
          </Text>
        )}

        {messages.map((message) => (
          <Message
            key={message.id}
            message={message}
            // A moderator can clear up somebody else's; anyone can remove
            // their own. The database enforces both regardless.
            canRemove={message.mine || canModerate(role)}
            onAuthor={message.authorId && !message.mine ? () => s.openPerson(message.authorId!) : undefined}
            onRemove={() => void (async () => {
              setError(null);
              try {
                await deleteCommunityMessage(message.id, message.imagePath);
                await load();
              } catch (e) { setError(errorMessage(e)); }
            })()}
          />
        ))}
      </View>
    </OverlayScaffold>
  );
}

function Message({ message, canRemove, onRemove, onAuthor }: {
  message: CommunityMessage;
  canRemove: boolean;
  onRemove: () => void;
  /** Opens the author's profile; absent for my own and for deleted accounts. */
  onAuthor?: () => void;
}) {
  const { c, t } = useTheme();
  return (
    <Row gap={10} style={{ alignItems: 'flex-start' }}>
      <Pressable onPress={onAuthor} disabled={!onAuthor} hitSlop={5}
        accessibilityRole={onAuthor ? 'button' : undefined}
        accessibilityLabel={onAuthor ? `Open ${message.authorName}'s profile` : undefined}>
        <Avatar initials={initials(message.authorName)} avatarUrl={message.authorAvatar}
          size={34} fontSize={12} />
      </Pressable>
      <View style={{
        flex: 1, minWidth: 0, backgroundColor: message.mine ? alpha(c.volt, 0.1) : c.surface,
        borderRadius: radii.input, borderColor: c.line, borderWidth: 1, padding: 12,
      }}>
        <Row gap={8} style={{ alignItems: 'center' }}>
          <Text numberOfLines={1} onPress={onAuthor} suppressHighlighting
            style={[t.labelSm, { color: c.txt, flex: 1 }]}>
            {message.authorName}
          </Text>
          {message.mine && <MicroBadge label="You" bg={c.surface2} fg={c.txt2} />}
          <Text style={[t.caption, { color: c.txt3 }]}>{messageTime(message.createdAt)}</Text>
          {canRemove && (
            <ConfirmIconButton
              icon="trash-2"
              size={14}
              accessibilityLabel={`Remove the message from ${message.authorName}`}
              confirm={{
                title: 'Remove this message?',
                body: message.mine
                  ? 'It disappears for everyone in the community.'
                  : 'It disappears for everyone. The person who wrote it is not told.',
                confirmLabel: 'Remove it',
              }}
              onPress={onRemove}
            />
          )}
        </Row>
        {!!message.imagePath && (
          <View style={{ marginTop: 6 }}>
            <ChatImage url={message.imageUrl} hasImage label={`Photo from ${message.authorName}`} />
          </View>
        )}
        {!!message.body && <Text style={[t.body, { color: c.soft, marginTop: 4 }]}>{message.body}</Text>}
      </View>
    </Row>
  );
}
