import 'package:flutter_test/flutter_test.dart';
import 'package:squad_hq/features/notifications/domain/entities/app_notification.dart';

void main() {
  test('A weather alert notification opens its match', () {
    expect(NotificationKind.fromDb('match_conditions'), NotificationKind.matchConditions);
    final notification = AppNotification(
      id: 'n-1',
      kind: NotificationKind.matchConditions,
      title: 'Rain likely for vs Red Lions',
      body: '70% chance of rain at kick-off. Kick-off Sat 12 Dec, 6:00 PM.',
      createdAt: DateTime(2026, 12, 12, 10),
      matchId: 'm-1',
    );
    expect(notification.target, NotificationTarget.match);
  });
}
