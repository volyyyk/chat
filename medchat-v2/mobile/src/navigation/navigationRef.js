import { createNavigationContainerRef } from '@react-navigation/native';

export const navigationRef = createNavigationContainerRef();
let pendingNotificationType = null;

const routeForNotification = (type) => {
  switch (type) {
    case 'message':
      return 'Chats';
    case 'appointment':
    case 'appointment_reminder':
      return 'Appointments';
    case 'backup':
      return 'Backup';
    case 'payment':
      return 'Settings';
    default:
      return 'NotificationsSettings';
  }
};

export const navigateFromNotification = (data = {}) => {
  const type = typeof data.type === 'string' ? data.type : 'system';
  if (!navigationRef.isReady()) {
    pendingNotificationType = type;
    return false;
  }
  navigationRef.navigate(routeForNotification(type));
  return true;
};

export const handlePendingNotificationNavigation = () => {
  if (!pendingNotificationType || !navigationRef.isReady()) return;
  const type = pendingNotificationType;
  pendingNotificationType = null;
  navigationRef.navigate(routeForNotification(type));
};
