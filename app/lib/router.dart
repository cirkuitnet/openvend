import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import 'admin/account_page.dart';
import 'admin/activity_page.dart';
import 'admin/ai_page.dart';
import 'admin/marketplace_settings_page.dart';
import 'admin/marketplaces_page.dart';
import 'admin/test_data_page.dart';
import 'admin/users_page.dart';
import 'admin/workers_page.dart';
import 'alerts/alerts_page.dart';
import 'auth/login_page.dart';
import 'auth/server_page.dart';
import 'auth/setup_page.dart';
import 'core/session.dart';
import 'home/home_page.dart';
import 'items/item_form_page.dart';
import 'items/item_page.dart';
import 'items/items_page.dart';
import 'notifications/notifications_page.dart';
import 'review/review_page.dart';
import 'shell.dart';

const _adminOnly = {'/ai', '/workers', '/users', '/test-data'};

/// Where to send someone, given who they are. Null: stay.
String? redirectFor(SessionState? session, Uri uri) {
  final path = uri.path;
  final atGate = path == '/login' || path == '/welcome' || path == '/server';
  switch (session) {
    case null:
      return null;
    case NoServer():
      return path == '/server' ? null : '/server';
    case SetupRequired():
      return path == '/welcome' ? null : '/welcome';
    case SignedOut():
      if (path == '/login') return null;
      return atGate || path == '/' ? '/login' : Uri(path: '/login', queryParameters: {'from': path}).toString();
    case SignedIn(:final user):
      if (atGate) {
        final from = uri.queryParameters['from'];
        return from != null && from.startsWith('/') && !from.startsWith('//') ? from : '/home';
      }
      if (path == '/' || (_adminOnly.contains(path) && !user.isAdmin)) return '/home';
      return null;
  }
}

final routerProvider = Provider<GoRouter>((ref) {
  final session = ValueNotifier<SessionState?>(null);
  ref
    ..listen(sessionProvider, (_, next) => session.value = next.value, fireImmediately: true)
    ..onDispose(session.dispose);

  GoRoute tab(String path, Widget page, {List<RouteBase> routes = const []}) => GoRoute(
    path: path,
    pageBuilder: (_, state) => NoTransitionPage(key: state.pageKey, child: page),
    routes: routes,
  );

  final router = GoRouter(
    initialLocation: '/',
    refreshListenable: session,
    redirect: (_, state) => redirectFor(session.value, state.uri),
    routes: [
      GoRoute(path: '/', redirect: (_, _) => '/home'),
      GoRoute(path: '/server', builder: (_, _) => const ServerPage()),
      GoRoute(path: '/welcome', builder: (_, _) => const SetupPage()),
      GoRoute(
        path: '/login',
        builder: (_, state) =>
            LoginPage(failure: state.uri.queryParameters['error'], from: state.uri.queryParameters['from']),
      ),
      ShellRoute(
        builder: (_, state, child) => AppShell(location: state.uri.path, child: child),
        routes: [
          tab('/home', const HomePage()),
          tab(
            '/items',
            const ItemsPage(),
            routes: [
              GoRoute(path: 'new', builder: (_, _) => const ItemFormPage()),
              GoRoute(
                path: ':id',
                builder: (_, state) => ItemPageView(id: state.pathParameters['id']!),
                routes: [
                  GoRoute(
                    path: 'edit',
                    builder: (_, state) => ItemEditLoader(id: state.pathParameters['id']!),
                  ),
                ],
              ),
            ],
          ),
          tab('/review', const ReviewPage()),
          tab('/alerts', const AlertsPage()),
          tab(
            '/marketplaces',
            const MarketplacesPage(),
            routes: [
              GoRoute(
                path: ':id',
                builder: (_, state) => MarketplaceSettingsLoader(id: state.pathParameters['id']!),
              ),
            ],
          ),
          tab('/activity', const ActivityPage()),
          tab('/ai', const AiPage()),
          tab('/notifications', const NotificationsPage()),
          tab('/workers', const WorkersPage()),
          tab('/users', const UsersPage()),
          tab('/test-data', const TestDataPage()),
          tab('/account', const AccountPage()),
          tab('/more', const MorePage()),
        ],
      ),
    ],
  );
  ref.onDispose(router.dispose);
  return router;
});
