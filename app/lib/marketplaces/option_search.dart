import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/errors.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';

/// Asks a marketplace what it has for some words.
typedef FindOptions = Future<List<ListingOption>> Function(BuildContext context, String words);

/// The last part of "Clothing > Women > Coats".
String categoryLeaf(String path) => path.split(' > ').last;

/// "Women > Coats": enough to tell it from other coats, where the whole path has no room.
String categoryShort(String path) {
  final parts = path.split(' > ');
  return parts.skip(parts.length > 2 ? parts.length - 2 : 0).join(' > ');
}

/// A list with a search box above it. Null: closed without choosing. No option: cleared, where [canClear].
///
/// With [find], what is typed goes to the marketplace, and [options] are only what shows before that.
/// Without options of its own, it starts with what the marketplace has for [about].
Future<({ListingOption? option})?> searchOptions(
  BuildContext context, {
  required String title,
  List<ListingOption> options = const [],
  String? chosen,
  FindOptions? find,
  String about = '',
  String hint = 'Search',
  bool canClear = true,
}) => showDialog(
  context: context,
  builder: (_) => _SearchDialog(
    title: title,
    options: options,
    chosen: chosen,
    find: find,
    about: about,
    hint: hint,
    canClear: canClear && chosen != null,
  ),
);

class _SearchDialog extends StatefulWidget {
  const _SearchDialog({
    required this.title,
    required this.options,
    required this.chosen,
    required this.find,
    required this.about,
    required this.hint,
    required this.canClear,
  });
  final String title;
  final List<ListingOption> options;
  final String? chosen;
  final FindOptions? find;
  final String about;
  final String hint;
  final bool canClear;

  @override
  State<_SearchDialog> createState() => _SearchDialogState();
}

class _SearchDialogState extends State<_SearchDialog> {
  /// A word is on its way, so wait for a pause before asking the marketplace.
  static const _pause = Duration(milliseconds: 350);
  static const _leastLetters = 2;

  final _text = TextEditingController();
  String _typed = '';
  Timer? _wait;

  /// The latest question. Answers to earlier ones come too late.
  int _asked = 0;
  bool _busy = false;
  String? _error;

  /// What shows before anyone types.
  late List<ListingOption> _ideas = widget.options;

  /// What the marketplace has for what was typed. Null: not asked.
  List<ListingOption>? _answer;

  @override
  void initState() {
    super.initState();
    _askForIdeas();
  }

  void _askForIdeas() {
    if (widget.find != null && _ideas.isEmpty && widget.about.isNotEmpty) _ask(widget.about, ideas: true);
  }

  @override
  void dispose() {
    _text.dispose();
    _wait?.cancel();
    super.dispose();
  }

  void _type(String text) {
    setState(() => _typed = text.trim());
    if (widget.find == null) return;
    _wait?.cancel();
    final asked = ++_asked;
    if (_typed.length < _leastLetters) {
      setState(() {
        _busy = false;
        _error = null;
        _answer = null;
      });
      // They may have been on their way when someone began to type.
      _askForIdeas();
      return;
    }
    setState(() => _busy = true);
    _wait = Timer(_pause, () {
      if (asked == _asked) _ask(_typed);
    });
  }

  /// The keyboard's search button: right away.
  void _submit(String text) {
    if (widget.find == null || text.trim().length < _leastLetters) return;
    _wait?.cancel();
    _ask(text.trim());
  }

  Future<void> _ask(String words, {bool ideas = false}) async {
    final asked = ++_asked;
    setState(() {
      _busy = true;
      _error = null;
    });
    List<ListingOption>? answer;
    String? error;
    try {
      answer = await widget.find!(context, words);
    } catch (e) {
      error = errorText(e);
    }
    if (!mounted || asked != _asked) return;
    setState(() {
      _busy = false;
      _error = error;
      ideas ? _ideas = answer ?? const [] : _answer = answer;
    });
  }

  /// Every word typed is somewhere in the name: "women shoes" finds "Women > Shoes".
  List<ListingOption> get _found {
    if (widget.find != null) return _answer ?? _ideas;
    final words = _typed.toLowerCase().split(RegExp(r'[^a-z0-9]+')).where((w) => w.isNotEmpty).toList();
    if (words.isEmpty) return widget.options;
    return [
      for (final o in widget.options)
        if (words.every(o.name.toLowerCase().contains)) o,
    ];
  }

  Widget _results() {
    final found = _found;
    if (_error case final error?) {
      return Align(
        alignment: Alignment.topCenter,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            spacing: 12,
            children: [
              ErrorNote(error),
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton(
                  onPressed: () => _typed.length < _leastLetters ? _askForIdeas() : _ask(_typed),
                  child: const Text('Try again'),
                ),
              ),
            ],
          ),
        ),
      );
    }
    if (found.isEmpty) {
      // Nothing was looked for yet, or the answer is still on its way.
      if (_busy || (widget.find != null && _answer == null)) return const SizedBox.shrink();
      return Align(
        alignment: Alignment.topCenter,
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Semantics(
            liveRegion: true,
            child: Text(_typed.isEmpty ? 'No match' : 'No match for "$_typed"', textAlign: TextAlign.center),
          ),
        ),
      );
    }
    final list = ListView.builder(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      itemCount: found.length,
      itemBuilder: (context, i) {
        final o = found[i];
        final leaf = categoryLeaf(o.name);
        return ListTile(
          title: Text(leaf),
          subtitle: leaf == o.name ? null : Text(o.name.substring(0, o.name.length - leaf.length - ' > '.length)),
          selected: o.id == widget.chosen,
          trailing: o.id == widget.chosen ? const Icon(Icons.check) : null,
          onTap: () => Navigator.pop(context, (option: o)),
        );
      },
    );
    // These are about to change, so nobody should tap one by accident.
    return IgnorePointer(
      ignoring: _busy,
      child: Opacity(opacity: _busy ? 0.5 : 1, child: list),
    );
  }

  @override
  Widget build(BuildContext context) {
    final body = Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 4, 0),
          child: Row(
            children: [
              Expanded(child: Text(widget.title, style: context.text.titleLarge)),
              if (widget.canClear)
                TextButton(onPressed: () => Navigator.pop(context, (option: null)), child: const Text('Clear')),
              IconButton(tooltip: 'Close', icon: const Icon(Icons.close), onPressed: () => Navigator.pop(context)),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
          child: TextField(
            autofocus: true,
            autocorrect: false,
            textInputAction: TextInputAction.search,
            controller: _text,
            decoration: InputDecoration(
              hintText: widget.hint,
              prefixIcon: const Icon(Icons.search),
              suffixIcon: _typed.isEmpty
                  ? null
                  : IconButton(
                      tooltip: 'Clear search',
                      icon: const Icon(Icons.close, size: 20),
                      onPressed: () {
                        _text.clear();
                        _type('');
                      },
                    ),
            ),
            onChanged: _type,
            onSubmitted: _submit,
          ),
        ),
        // Always as high, so that the list stays where it is.
        SizedBox(height: 4, child: _busy ? const LinearProgressIndicator(semanticsLabel: 'Searching') : null),
        Expanded(child: _results()),
      ],
    );
    // The whole screen on a phone, where a menu has no room.
    if (MediaQuery.sizeOf(context).width < 600) {
      return Dialog.fullscreen(child: SafeArea(child: body));
    }
    return Dialog(
      child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 480, maxHeight: 560), child: body),
    );
  }
}
