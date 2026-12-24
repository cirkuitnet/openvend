import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../theme.dart';
import '../widgets/tags_field.dart';

/// The server reads this many photos, the cover first.
const _maxPhotos = 4;

/// Under the photos of an item: fills in the form from them, if the AI features are on.
///
/// Only empty fields are filled. What a person typed stays, with the suggestion next to it.
/// Nothing is saved until they press Save.
class DraftSection extends ConsumerStatefulWidget {
  const DraftSection({
    super.key,
    required this.isNew,
    required this.photos,
    required this.title,
    required this.description,
    required this.brand,
    required this.size,
    required this.condition,
    required this.category,
    required this.tags,
  });
  final bool isNew;
  final List<DraftPhoto> photos;
  final TextEditingController title;
  final TextEditingController description;
  final TextEditingController brand;
  final TextEditingController size;
  final TextEditingController condition;
  final TextEditingController category;
  final TagsEditor tags;

  @override
  ConsumerState<DraftSection> createState() => _DraftSectionState();
}

class _DraftSectionState extends ConsumerState<DraftSection> {
  CancelToken? _running;
  String? _error;
  ListingDraft? _draft;

  /// What the AI wrote, by field. A field that still holds it can be undone or written again.
  final Map<TextEditingController, String> _written = {};

  /// What a person had typed where they chose the suggestion instead.
  final Map<TextEditingController, String> _before = {};
  List<String> _addedTags = const [];

  /// Suggestions for fields a person had filled in already.
  Map<TextEditingController, String> _instead = {};

  late final Map<TextEditingController, (String, String? Function(ListingDraft))> _fields = {
    widget.title: ('title', (d) => d.title),
    widget.description: ('description', (d) => d.description),
    widget.brand: ('brand', (d) => d.brand),
    widget.size: ('size', (d) => d.size),
    widget.condition: ('condition', (d) => d.condition),
    widget.category: ('category', (d) => d.category),
  };

  @override
  void didUpdateWidget(DraftSection old) {
    super.didUpdateWidget(old);
    final first = old.photos.isEmpty && widget.photos.isNotEmpty;
    final auto = ref.read(aiFeaturesProvider).value?.autoDraft ?? false;
    if (first && auto && widget.isNew && _draft == null && _running == null) unawaited(_run());
  }

  @override
  void dispose() {
    _running?.cancel();
    super.dispose();
  }

  bool _isOurs(TextEditingController c) => c.text.trim().isEmpty || c.text == _written[c];

  Future<void> _run() async {
    final cancel = CancelToken();
    // What the person typed helps: they may know the brand or where it came from.
    final known = [
      for (final MapEntry(key: c, value: (name, _)) in _fields.entries)
        if (!_isOurs(c)) '$name: ${c.text.trim()}',
    ].join('\n');
    setState(() {
      _running = cancel;
      _error = null;
    });
    try {
      final photos = widget.photos.take(_maxPhotos).toList();
      final note = known.length > 1000 ? known.substring(0, 1000) : known;
      final draft = await draftListing(ref.read(dioProvider), photos, note, cancel);
      if (mounted) setState(() => _fill(draft));
    } catch (e) {
      if (mounted && !cancel.isCancelled) setState(() => _error = errorText(e));
    } finally {
      if (mounted) setState(() => _running = null);
    }
  }

  void _fill(ListingDraft draft) {
    _draft = draft;
    _instead = {};
    for (final MapEntry(key: c, value: (_, read)) in _fields.entries) {
      final text = read(draft);
      if (text == null) continue;
      if (_isOurs(c)) {
        _write(c, text);
      } else if (c.text.trim() != text) {
        _instead[c] = text;
      }
    }
    final fresh = draft.tags.where((t) => !widget.tags.has(t)).toList();
    _changeTags(() => widget.tags.add(fresh.join(',')));
    _addedTags = [..._addedTags, ...fresh];
  }

  void _write(TextEditingController c, String text) {
    c.text = text;
    _written[c] = text;
  }

  /// Adding a tag clears the field where someone may be typing one.
  void _changeTags(VoidCallback change) {
    final typing = widget.tags.text.value;
    widget.tags.text.clear();
    change();
    widget.tags.text.value = typing;
  }

  void _undo() => setState(() {
    for (final MapEntry(key: c, value: text) in _written.entries) {
      if (c.text == text) c.text = _before[c] ?? '';
    }
    for (final tag in _addedTags) {
      widget.tags.remove(tag);
    }
    _written.clear();
    _before.clear();
    _addedTags = const [];
    _instead = {};
    _draft = null;
  });

  String _filled() {
    final names = [
      for (final MapEntry(key: c, value: (name, _)) in _fields.entries)
        if (_written.containsKey(c)) name,
      if (_addedTags.isNotEmpty) 'tags',
    ];
    if (names.isEmpty) return _instead.isEmpty ? 'The AI found nothing to add.' : 'The AI has suggestions.';
    final list = names.length == 1 ? names.single : '${names.take(names.length - 1).join(', ')} and ${names.last}';
    return 'The AI filled in the $list. It can be wrong, so check before you save.';
  }

  @override
  Widget build(BuildContext context) {
    final on = ref.watch(aiFeaturesProvider).value?.draft ?? false;
    if (!on || widget.photos.isEmpty) return const SizedBox.shrink();

    if (_running case final running?) {
      return _box(context, [
        Row(
          spacing: 12,
          children: [
            const SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2.5)),
            const Expanded(child: Text('Reading the photos. You can keep typing.')),
            TextButton(
              onPressed: () {
                running.cancel();
                setState(() => _running = null);
              },
              child: const Text('Stop'),
            ),
          ],
        ),
      ]);
    }
    final again = TextButton.icon(
      onPressed: _run,
      icon: const Icon(Icons.auto_awesome_outlined, size: 18),
      label: Text(_draft == null && _error == null ? 'Suggest details from the photos' : 'Try again'),
    );
    final draft = _draft;
    if (draft == null && _error == null) return Align(alignment: Alignment.centerLeft, child: again);

    return _box(context, [
      if (_error case final error?)
        Text(error, style: TextStyle(color: context.colors.error))
      else
        Semantics(liveRegion: true, child: Text(_filled())),
      if (_error == null)
        for (final question in draft!.check)
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 8,
            children: [
              Icon(Icons.help_outline, size: 18, color: context.colors.onSurfaceVariant),
              Expanded(child: Text(question, style: context.text.bodyMedium)),
            ],
          ),
      for (final MapEntry(key: c, value: text) in _instead.entries.toList())
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 8,
          children: [
            Expanded(
              child: Text.rich(
                TextSpan(
                  children: [
                    TextSpan(text: 'Another ${_fields[c]!.$1}: ', style: context.text.labelLarge),
                    TextSpan(text: text),
                  ],
                ),
              ),
            ),
            TextButton(
              onPressed: () => setState(() {
                _before[c] = c.text;
                _write(c, text);
                _instead.remove(c);
              }),
              child: const Text('Use'),
            ),
          ],
        ),
      Wrap(
        spacing: 4,
        children: [
          again,
          if (_written.isNotEmpty || _addedTags.isNotEmpty)
            TextButton(onPressed: _undo, child: const Text('Remove suggestions')),
        ],
      ),
    ]);
  }

  Widget _box(BuildContext context, List<Widget> children) => Container(
    padding: const EdgeInsets.fromLTRB(14, 12, 14, 8),
    decoration: BoxDecoration(
      color: context.colors.surfaceContainerLowest,
      borderRadius: BorderRadius.circular(10),
      border: Border.all(color: context.colors.outlineVariant),
    ),
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: children),
  );
}
