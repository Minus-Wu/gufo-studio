import React from 'react';
import {
  Code2,
  Feather,
  Image as ImageIcon,
  LayoutGrid,
  MessageSquare,
  Mic,
  Music,
} from 'lucide-react';
import { TranslationKey } from '../../utils/i18n';
import { ProjectTab } from './workspaceTabs';

export const PROJECT_TAB_META: Record<
  ProjectTab,
  { labelKey: TranslationKey; icon: React.ReactNode }
> = {
  project: { labelKey: 'workspace.overview', icon: <LayoutGrid size={14} /> },
  chat: { labelKey: 'nav.chat', icon: <MessageSquare size={14} /> },
  image: { labelKey: 'nav.image', icon: <ImageIcon size={14} /> },
  audio: { labelKey: 'nav.audio', icon: <Mic size={14} /> },
  music: { labelKey: 'nav.music', icon: <Music size={14} /> },
  code: { labelKey: 'nav.code', icon: <Code2 size={14} /> },
  writing: { labelKey: 'nav.writing', icon: <Feather size={14} /> },
};
