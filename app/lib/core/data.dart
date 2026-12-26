import 'dart:math';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show ProviderOrFamily;

import 'api.dart';
import 'format.dart';
import 'marketplaces.dart';

/// The most the server sends at once.
const _maxPage = 500;

final statsProvider = FutureProvider<Stats>((ref) => ref.watch(apiProvider).items.getStats());

final itemProvider = FutureProvider.autoDispose.family<ItemDetail, String>(
  (ref, id) => ref.watch(apiProvider).items.getItem(id: id),
);

final tagsProvider = FutureProvider.autoDispose<List<Tag>>((ref) => ref.watch(apiProvider).tags.listTags());

/// What may be the same, loaded page by page.
class MatchesNotifier extends AsyncNotifier<Matches> {
  static const pageSize = 30;
  int _wanted = pageSize;
  bool _loadingMore = false;

  /// A refresh reloads everything already on screen, so nobody loses their place.
  @override
  Future<Matches> build() {
    ref.watch(apiProvider);
    return _load(const [], _wanted);
  }

  /// [before] and the ones after them, until there are [count].
  Future<Matches> _load(List<Match> before, int count) async {
    final client = ref.read(apiProvider).matches;
    var all = before;
    while (true) {
      final next = await client.listMatches(offset: all.length, limit: min(count - all.length, _maxPage));
      final seen = all.map((m) => m.id).toSet();
      final added = next.matches.where((m) => !seen.contains(m.id)).toList();
      all = [...all, ...added];
      // Nothing new: the order changed meanwhile. The rest comes with the next refresh.
      if (all.length >= min(count, next.total) || added.isEmpty) {
        return Matches(matches: all, total: added.isEmpty ? all.length : next.total);
      }
    }
  }

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || current.complete) return;
    _loadingMore = true;
    try {
      final next = await _load(current.matches, current.matches.length + pageSize);
      // Refreshed in the meantime: that is newer.
      if (!ref.mounted || !identical(state.value, current)) return;
      _wanted = max(pageSize, next.matches.length);
      state = AsyncData(next);
    } finally {
      _loadingMore = false;
    }
  }
}

extension MatchesX on Matches {
  bool get complete => matches.length >= total;
}

extension MatchX on Match {
  /// The same while the question is: it changes when another item becomes the best guess.
  String get id => '${from.id} ${items.firstOrNull?.id}';
}

final matchesProvider = AsyncNotifierProvider.autoDispose<MatchesNotifier, Matches>(MatchesNotifier.new);

final ignoredListingsProvider = FutureProvider.autoDispose<List<Listing>>(
  (ref) async =>
      (await ref.watch(apiProvider).listings.listListings(linkState: LinkState.ignored, limit: 500)).listings,
);

final alertsProvider = FutureProvider.autoDispose.family<List<Alert>, bool>(
  (ref, includeResolved) => ref.watch(apiProvider).alerts.listAlerts(includeResolved: '$includeResolved'),
);

final marketplacesProvider = FutureProvider<List<Marketplace>>(
  (ref) => ref.watch(apiProvider).marketplaces.listMarketplaces(),
);

final accountsProvider = FutureProvider<List<Account>>((ref) => ref.watch(apiProvider).accounts.listAccounts());

/// Why an account lists nothing for now. Null when it does.
String? holdReason(PostingHold hold, Marketplace? market) => switch (hold) {
  PostingHold.off => 'Listing is off in the settings',
  PostingHold.setup => market?.setupHint ?? 'Finish its settings first',
  PostingHold.check => 'Listing is on hold. Check your alerts first',
  PostingHold.firstImport => 'Starts after the first import',
  _ => null,
};

/// Why an item in line isn't up yet. Null when only its turn hasn't come.
String? waitReason(ItemMarketplace m, Markets markets) {
  String? held(PostingHold hold) => holdReason(hold, markets[m.marketplace]);
  final until = m.waitsUntil == null ? 'later' : 'after ${timeOrDay(m.waitsUntil!)}';
  return switch (m.waitsFor) {
    WaitReason.off => held(PostingHold.off),
    WaitReason.setup => held(PostingHold.setup),
    WaitReason.firstImport => held(PostingHold.firstImport),
    WaitReason.check => held(PostingHold.check),
    WaitReason.disconnected => 'Reconnect ${markets.name(m.marketplace)} first',
    WaitReason.worker => "The browser worker isn't running",
    WaitReason.photos => 'Its photos are still downloading',
    WaitReason.hours => 'Goes up $until',
    WaitReason.retry => "Didn't work yet. Tries again $until",
    _ => null,
  };
}

final importsProvider = FutureProvider.autoDispose.family<List<ImportRun>, String>(
  (ref, accountId) => ref.watch(apiProvider).accounts.listImports(id: accountId),
);

final jobsProvider = FutureProvider.autoDispose.family<List<Job>, JobStatus?>(
  (ref, status) => ref.watch(apiProvider).jobs.listJobs(status: status, limit: 100),
);

final workersProvider = FutureProvider.autoDispose<List<Worker>>((ref) => ref.watch(apiProvider).workers.listWorkers());

/// Workers check in at least every 25 seconds, so a running one is never quiet for minutes.
bool workerOnline(Worker w) =>
    w.lastSeenAt != null && DateTime.now().difference(w.lastSeenAt!) < const Duration(minutes: 3);

final usersProvider = FutureProvider.autoDispose<List<User>>((ref) => ref.watch(apiProvider).auth.listUsers());

final loginSettingsProvider = FutureProvider.autoDispose<LoginProviderSettings>(
  (ref) => ref.watch(apiProvider).auth.getLoginProvider(),
);

/// What the AI features can do here, if an admin turned them on.
final aiFeaturesProvider = FutureProvider.autoDispose<AiFeatures>((ref) => ref.watch(apiProvider).ai.getAiFeatures());

final aiSettingsProvider = FutureProvider.autoDispose<AiSettings?>(
  (ref) async => (await ref.watch(apiProvider).ai.getAiSettings()).settings,
);

final skuSettingsProvider = FutureProvider.autoDispose<SkuSettings>(
  (ref) => ref.watch(apiProvider).items.getSkuSettings(),
);

/// The filters behind the Filters button. Days count from when an item was first listed.
typedef ItemFilters = ({
  int? minPriceCents,
  int? maxPriceCents,
  String? marketplace,
  int? minDays,
  int? maxDays,
  ItemMissing? missing,
});

const ItemFilters noFilters = (
  minPriceCents: null,
  maxPriceCents: null,
  marketplace: null,
  minDays: null,
  maxDays: null,
  missing: null,
);

typedef ItemsQuery = ({ItemStatus? status, String text, String? tag, ItemFilters filters, ItemSort? sort});

class ItemsQueryNotifier extends Notifier<ItemsQuery> {
  @override
  ItemsQuery build() => (status: ItemStatus.active, text: '', tag: null, filters: noFilters, sort: null);

  void _set({ItemStatus? status, String? text, String? tag, ItemFilters? filters, ItemSort? sort}) =>
      state = (status: status, text: text ?? state.text, tag: tag, filters: filters ?? state.filters, sort: sort);

  void setStatus(ItemStatus? status) => _set(status: status, tag: state.tag, sort: state.sort);
  void setText(String text) => _set(status: state.status, text: text, tag: state.tag, sort: state.sort);
  void setTag(String? tag) => _set(status: state.status, tag: tag, sort: state.sort);
  void setFilters(ItemFilters filters) =>
      _set(status: state.status, tag: state.tag, filters: filters, sort: state.sort);
  void setSort(ItemSort? sort) => _set(status: state.status, tag: state.tag, sort: sort);

  /// Everything with [tag], whatever its status.
  void showTag(String tag) => _set(text: '', tag: tag, filters: noFilters);

  /// What the AI made of a sentence, in place of whatever was set before.
  void apply(SmartSearchResult r) => state = (
    status: r.status,
    text: r.q ?? '',
    tag: r.tag,
    filters: (
      minPriceCents: r.minPriceCents,
      maxPriceCents: r.maxPriceCents,
      marketplace: r.marketplace,
      minDays: r.minDays,
      maxDays: r.maxDays,
      missing: r.missing,
    ),
    sort: r.sort,
  );
}

final itemsQueryProvider = NotifierProvider<ItemsQueryNotifier, ItemsQuery>(ItemsQueryNotifier.new);

/// The items for one search, loaded page by page.
class ItemsNotifier extends AsyncNotifier<ItemPage> {
  ItemsNotifier(this.query);
  final ItemsQuery query;

  static const pageSize = 60;
  int _loaded = pageSize;
  bool _loadingMore = false;

  Future<ItemPage> _fetch(int offset, int limit) => ref
      .read(apiProvider)
      .items
      .listItems(
        status: query.status,
        q: query.text.isEmpty ? null : query.text,
        tag: query.tag,
        minPriceCents: query.filters.minPriceCents,
        maxPriceCents: query.filters.maxPriceCents,
        marketplace: query.filters.marketplace,
        minDays: query.filters.minDays,
        maxDays: query.filters.maxDays,
        missing: query.filters.missing,
        sort: query.sort,
        offset: offset,
        limit: limit,
      );

  /// A refresh reloads everything already on screen, so scrolling back doesn't lose its place.
  @override
  Future<ItemPage> build() async {
    final wanted = max(_loaded, pageSize);
    var page = await _fetch(0, min(wanted, _maxPage));
    while (ref.mounted && page.items.length < min(wanted, page.total)) {
      final before = page.items.length;
      page = _join(page, await _fetch(before, min(wanted - before, _maxPage)));
      if (page.items.length == before) break;
    }
    return page;
  }

  static ItemPage _join(ItemPage page, ItemPage next) {
    final seen = page.items.map((i) => i.id).toSet();
    return ItemPage(
      items: [...page.items, ...next.items.where((i) => !seen.contains(i.id))],
      total: next.total,
      similar: next.similar,
    );
  }

  Future<void> loadMore() async {
    final current = state.value;
    if (_loadingMore || state.isLoading || current == null || current.items.length >= current.total) return;
    _loadingMore = true;
    try {
      final next = await _fetch(current.items.length, pageSize);
      // Refreshed in the meantime: that is newer.
      if (!ref.mounted || !identical(state.value, current)) return;
      final page = _join(current, next);
      _loaded = page.items.length;
      state = AsyncData(page);
    } finally {
      _loadingMore = false;
    }
  }
}

final itemsProvider = AsyncNotifierProvider.autoDispose.family<ItemsNotifier, ItemPage, ItemsQuery>(ItemsNotifier.new);

/// After anything that changes items, listings or alerts. They affect each other (a sale ends
/// listings, a link clears a review), so refresh them together.
void refreshInventory(void Function(ProviderOrFamily) invalidate) {
  for (final p in <ProviderOrFamily>[
    statsProvider,
    itemsProvider,
    itemProvider,
    tagsProvider,
    skuSettingsProvider,
    matchesProvider,
    ignoredListingsProvider,
    alertsProvider,
  ]) {
    invalidate(p);
  }
}
