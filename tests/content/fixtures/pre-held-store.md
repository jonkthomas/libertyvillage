Frozen ordinary store from #277 commit 9a7034394420af99041dffc7c380d35e8d39f15e.

The adjacent pre-held-store.mjs.txt is the complete, unchanged store source. The held rollback test resolves its shared dependency imports against the checkout and executes this older store against the retained forward schema. Keeping the source here lets depth-one CI run the compatibility proof without Git history.
