#pragma once

#include <mfidl.h>
#include <mfapi.h>
#include <mfobjects.h>
#include "../native/shared_abi/OwnedBoundary.h"

#ifndef METHODASYNCCALLBACK
#define METHODASYNCCALLBACK(Parent, AsyncCallback, pfnCallback) \
class Callback##AsyncCallback :\
    public IMFAsyncCallback \
{ \
public: \
    Callback##AsyncCallback() : \
        _parent(((Parent*)((BYTE*)this - offsetof(Parent, m_x##AsyncCallback)))), \
        _dwQueueID( MFASYNC_CALLBACK_QUEUE_MULTITHREADED ) \
    { \
    } \
\
    STDMETHOD_( ULONG, AddRef )() \
    { \
        return RunOwnedBoundary(_failure, #AsyncCallback "-add-ref", [&]() -> ULONG { return _parent->AddRef(); }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; }); \
    } \
    STDMETHOD_( ULONG, Release )() \
    { \
        RetainedOwnerFailure releaseFailure; \
        return RunOwnedBoundary(releaseFailure, #AsyncCallback "-release", [&]() -> ULONG { return _parent->Release(); }, OwnedBoundaryCompletion{}, []() noexcept -> ULONG { return 0; }); \
    } \
    STDMETHOD( QueryInterface )( REFIID riid, void **ppvObject ) \
    { \
        return RunOwnedBoundary(_failure, #AsyncCallback "-query", [&]() -> HRESULT { \
        if (!ppvObject) return E_POINTER; \
        if (riid == IID_IMFAsyncCallback || riid == IID_IUnknown) \
        { \
            (*ppvObject) = this; \
            AddRef(); \
            return S_OK; \
        } \
        *ppvObject = NULL; \
        return E_NOINTERFACE; \
        }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; }); \
    } \
    STDMETHOD( GetParameters )( \
        /* [out] */ __RPC__out DWORD *pdwFlags, \
        /* [out] */ __RPC__out DWORD *pdwQueue) \
    { \
        return RunOwnedBoundary(_failure, #AsyncCallback "-parameters", [&]() -> HRESULT { \
        if (!pdwFlags || !pdwQueue) return E_POINTER; \
        *pdwFlags = 0; \
        *pdwQueue = _dwQueueID; \
        return S_OK; \
        }, OwnedBoundaryCompletion{}, []() noexcept -> HRESULT { return E_FAIL; }); \
    } \
    STDMETHOD( Invoke )( /* [out] */ __RPC__out IMFAsyncResult * pResult ) \
    { \
        HRESULT result = E_FAIL; \
        RunOwnedBoundary(_failure, #AsyncCallback, [&] { result = _parent->pfnCallback(pResult); }, OwnedBoundaryCompletion{}); \
        return result; \
    } \
    void SetQueueID( DWORD dwQueueID ) { _dwQueueID = dwQueueID; } \
\
protected: \
    RetainedOwnerFailure _failure; \
    Parent* _parent; \
    DWORD   _dwQueueID; \
           \
} m_x##AsyncCallback;
#endif
